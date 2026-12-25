/**
 * Runs every test file against the Docker Postgres topology.
 *
 * The file list is discovered. `examples/` is not part of it: those tests run
 * in the frameworks job with that directory as cwd. `POSTGRES_EXCLUSIONS`
 * (`scripts/postgres-exclusions.ts`) is the only place a discovered file may be
 * left out, and each entry says why.
 * `POSTGRES_KNOWN_FAILURES` names a
 * file that fails on a major, with the reason. The suite still runs that file.
 * A known failure that starts passing fails the run.
 *
 *   REQUIRE_DOCKER=1 bun ./scripts/postgres-suite.ts
 *   REQUIRE_DOCKER=1 bun ./scripts/postgres-suite.ts --shard isolation
 *   REQUIRE_DOCKER=1 bun ./scripts/postgres-suite.ts --failed
 *   REQUIRE_DOCKER=1 bun ./scripts/postgres-suite.ts --files tests/a-pg.test.ts,tests/b-pg.test.ts
 *   REQUIRE_DOCKER=1 bun ./scripts/postgres-suite.ts --zones
 *
 * A local run records the files that failed, per major and shard, in `.cache/test-resume/`.
 * `--failed` reruns only those, with `--bail`. It caches no pass: a source change can break a
 * file that passed, so the full run stays the authority and a `--failed` pass says so.
 * With `CI` set nothing is recorded and `--failed` runs everything.
 *
 * With `--shard`, the files run in two steps: `bun test --parallel=2` over every file that is not
 * in the serial lane (`scripts/postgres-serial-lane.ts`), then the lane one file at a time. Both
 * steps always run, so one failure does not hide the other step's. Without `--shard` the whole
 * suite runs one file at a time.
 *
 * `--files` runs only those files, with the lane rules of a shard: CI uses it for the Postgres
 * test files a pull request changes when it does not start the suite. `--zones` runs
 * {@link TZ_FILES} once in each of {@link TZ_ZONES}: one suite shard does.
 *
 * While the files run, the primary's connection count is sampled every 2 s. The peak and
 * `max_connections` go to the job summary, and a peak at 70% of the limit or more prints a
 * warning. It never fails the run.
 */

import { appendFileSync, mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";

import { postgresVersionFromEnv, type PostgresVersion } from "../packages/harness/src/version.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import {
  SHARD_WORKERS,
  parsePostgresShard,
  postgresShards,
  type PostgresShard,
} from "./ci-postgres-shards.js";
import { POSTGRES_EXCLUSIONS, type PostgresExclusion } from "./postgres-exclusions.js";
import { splitSerialLane } from "./postgres-serial-lane.js";
import { repoRoot } from "./root.js";
import {
  cachesOff,
  failedAfter,
  readState,
  runTracked,
  stateFile,
  writeState,
  type TestRun,
} from "./test-state.js";

export { POSTGRES_EXCLUSIONS, type PostgresExclusion };

/** A test file that fails on one or more majors, and why. */
export type PostgresKnownFailure = {
  /** Path from the repository root, with `/` separators. */
  readonly file: string;
  /** Majors on which the file is expected to fail. */
  readonly versions: readonly PostgresVersion[];
  /** What the failure is. The product code is left as it is. */
  readonly reason: string;
};

/**
 * Files that fail on a listed major.
 *
 * The suite runs them and requires a non-zero exit. On any other major they
 * join the passing set.
 */
export const POSTGRES_KNOWN_FAILURES: readonly PostgresKnownFailure[] = [];

/** Files whose results depend on the session time zone and read through the drivers. */
export const TZ_FILES = [
  "tests/time-modes-pg.test.ts",
  "tests/interval-timetz-pg.test.ts",
  "tests/pg-codecs.test.ts",
  "tests/buckets-pg.test.ts",
  "tests/partition-temporal.test.ts",
  "tests/column-type-storage-pg.test.ts",
  "tests/page-keyset-bound-pg.test.ts",
] as const;

/** Zones the time files run in: a fixed offset, and one that has a DST gap. */
export const TZ_ZONES = ["Asia/Riyadh", "America/Los_Angeles"] as const;

/** Which files the suite runs, skips, and expects to fail. */
export type PostgresSuitePlan = {
  readonly version: string;
  /** Discovered files that must pass. */
  readonly run: readonly string[];
  /** Files named in {@link POSTGRES_EXCLUSIONS}. */
  readonly excluded: readonly PostgresExclusion[];
  /** Files that must fail on this major. */
  readonly known: readonly PostgresKnownFailure[];
};

const TEST_FILE = /(?:\.test|\.spec|_test)\.[cm]?[jt]sx?$/;

/**
 * Test files Bun would pick up, as paths relative to `root`.
 *
 * @param root - Repository root
 * @returns Sorted relative paths
 */
export function discoverTestFiles(root: string): readonly string[] {
  const files: string[] = [];
  walk(root, root, files);
  files.sort();
  return files;
}

/**
 * Splits the discovered files for one Postgres major.
 *
 * @param root - Repository root
 * @param version - Major the topology is running
 * @returns The plan for that major
 */
export function postgresSuitePlan(root: string, version: string): PostgresSuitePlan {
  const excluded = new Set(POSTGRES_EXCLUSIONS.map((item) => item.file));
  const known = POSTGRES_KNOWN_FAILURES.filter((item) =>
    (item.versions as readonly string[]).includes(version),
  );
  const knownFiles = new Set(known.map((item) => item.file));
  const run: string[] = [];
  for (const file of discoverTestFiles(root)) {
    if (excluded.has(file) || knownFiles.has(file)) continue;
    run.push(file);
  }
  return { version, run, excluded: POSTGRES_EXCLUSIONS, known };
}

function walk(root: string, dir: string, files: string[]): void {
  // The entry types come with the listing. A test beside this one removes its
  // scratch at any moment, so a `stat` of a listed name can find nothing.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const { name } = entry;
    // `bun test` skips hidden entries. `examples/` tests boot a framework app from
    // that directory. The frameworks job runs them. This suite and the `test /`
    // groups do not.
    if (name.startsWith(".") || name === "node_modules" || name === "dist" || name === "examples") {
      continue;
    }
    const path = join(dir, name);
    if (entry.isDirectory()) {
      walk(root, path, files);
      continue;
    }
    if (entry.isFile() && TEST_FILE.test(name)) {
      files.push(relative(root, path).split(sep).join("/"));
    }
  }
}

/**
 * A TCP probe of the topology primary. A refused connection means every
 * Postgres test in the run will skip.
 *
 * @param url - `postgres://` URL of the primary
 * @returns False when nothing listens
 */
export async function postgresReachable(url: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const port = parsed.port === "" ? 5432 : Number(parsed.port);
  if (!Number.isInteger(port)) return false;
  // Bun.connect has no timeout. Bound the probe here and close a late socket,
  // or the process sits on a kernel TCP timeout of about 200s.
  let settled = false;
  let opened: { end(): void } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connect = Bun.connect({
    hostname: parsed.hostname,
    port,
    socket: {
      data() {},
      error() {},
    },
  }).then(
    (socket) => {
      if (settled) socket.end();
      else opened = socket;
      return true;
    },
    () => false,
  );
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 2_000);
  });
  try {
    return await Promise.race([connect, bound]);
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    opened?.end();
  }
}

/**
 * Fails the suite on CI when no database listens; otherwise says so loudly.
 *
 * A `DATABASE_URL` pointing at an existing server is orthogonal: the probe
 * only reads the topology primary, and nothing about `DATABASE_URL` changes.
 *
 * @param files - How many files the plan would run
 */
async function preflightPostgres(files: number): Promise<void> {
  const url = primaryUrl();
  const probe = postgresReachable(url);
  // A hung probe must not surface as an unhandled rejection after the race.
  probe.catch(() => {});
  const status = await Promise.race([
    probe.then((ok): "up" | "down" => (ok ? "up" : "down")),
    Bun.sleep(2_000).then((): "slow" => "slow"),
  ]);
  if (status === "up") return;
  console.error(
    `[postgres-suite] Postgres is not reachable at ${url}: ` +
      `${String(files)} files would run with every Postgres test SKIPPED.`,
  );
  if (process.env.CI === "true") {
    console.error("[postgres-suite] CI=true: failing instead of running a skipped Postgres suite.");
    process.exit(1);
  }
}

/** Bun's 5 s default is too short under `--parallel`, and bunfig's `[test]` timeout is not read. */
const TEST_TIMEOUT = "--timeout=30000";

/** One `bun test` invocation of a run. */
export type SuiteStep = {
  /** Flags before the files. */
  readonly flags: readonly string[];
  /** Test files, repository-root paths. */
  readonly files: readonly string[];
};

/**
 * The `bun test` invocations for one run: the parallel batch and then the serial lane on a shard,
 * or one serial run of everything. A step with no files is left out.
 *
 * @param files - Files to run
 * @param sharded - Whether this is one CI shard
 * @returns The steps, in order
 */
export function suiteSteps(files: readonly string[], sharded: boolean): readonly SuiteStep[] {
  const split = sharded ? splitSerialLane(files) : { parallel: [], serial: files };
  return [
    { flags: [`--parallel=${String(SHARD_WORKERS)}`], files: split.parallel },
    { flags: [], files: split.serial },
  ].filter((step) => step.files.length > 0);
}

/**
 * Runs `bun test` on these files against the topology.
 *
 * @param root - Repository root
 * @param files - Test files
 * @param env - Extra environment for the children
 * @param extra - Flags before the files
 * @param track - Whether to report which files failed. Off in CI
 * @returns The exit code and the files that failed, when tracked
 */
async function runBunTest(
  root: string,
  files: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  extra: readonly string[],
  track: boolean,
): Promise<TestRun> {
  // CI names a fresh file here; Bun writes per-file durations to it after
  // each step and `scripts/ci-timings.ts` reads it.
  const timings = process.env.OKM_TEST_TIMINGS;
  const flags =
    timings === undefined || timings === "" ? [] : [`--timings=${timings}`, "--update-timings"];
  // `./` makes each argument a path. A bare one is a filter that could pull in a lane file.
  const args = [TEST_TIMEOUT, ...flags, ...extra, ...files.map((file) => `./${file}`)];
  const childEnv = { ...process.env, REQUIRE_DOCKER: "1", ...env };
  if (track) return runTracked(root, args, childEnv);
  const proc = Bun.spawn(["bun", "test", ...args], {
    cwd: root,
    env: childEnv,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code === null) throw new Error("bun test did not exit");
  return { code, ran: [], failed: [] };
}

/**
 * Runs every step, also after one fails, and reports them as one run.
 *
 * @param root - Repository root
 * @param steps - From {@link suiteSteps}
 * @param env - Extra environment for the children
 * @param extra - Flags before each step's files. With `--bail` a failed step is the last one
 * @param track - Whether to report which files failed
 * @returns The first non-zero exit code, or 0, and the files of every step
 */
async function runSteps(
  root: string,
  steps: readonly SuiteStep[],
  env: Readonly<Record<string, string | undefined>>,
  extra: readonly string[],
  track: boolean,
): Promise<TestRun> {
  let code = 0;
  const ran: string[] = [];
  const failed: string[] = [];
  for (const step of steps) {
    const run = await runBunTest(root, step.files, env, [...step.flags, ...extra], track);
    if (code === 0) code = run.code;
    ran.push(...run.ran);
    failed.push(...run.failed);
    if (run.code !== 0 && extra.includes("--bail")) break;
  }
  return { code, ran, failed };
}

/**
 * Counts the skipped Postgres tests the children recorded.
 *
 * Each `postgresTest` skip appends one byte to `path`. The count is exact:
 * only harness-gated Postgres skips write it, never a bare `test.skip`.
 *
 * @param path - Counter file the children shared
 * @returns Skipped Postgres tests
 */
export function readSkipCount(path: string): number {
  try {
    return readFileSync(path, "utf8").split("\n").length - 1;
  } catch {
    return 0;
  }
}

/** Failed files of the last local run of one major and shard. */
export type FailedState = { readonly version: 1; readonly failed: readonly string[] | "unknown" };

function isFailedState(value: unknown): value is FailedState {
  if (typeof value !== "object" || value === null) return false;
  const state = value as Record<string, unknown>;
  return (
    state.version === 1 &&
    (state.failed === "unknown" ||
      (Array.isArray(state.failed) && state.failed.every((file) => typeof file === "string")))
  );
}

/**
 * Where the failed files of one major and shard are kept.
 *
 * @param root - Repository root
 * @param version - Postgres major
 * @param shard - Shard, or undefined for the whole suite
 */
export function failedStatePath(root: string, version: string, shard: string | undefined): string {
  const name = `postgres-${version}-${shard === undefined ? "all" : shard.replaceAll(" ", "-")}.json`;
  return stateFile(root, "test-resume", name);
}

/**
 * Which files a run starts with.
 *
 * `--failed` reruns the recorded failures. Anything it cannot rerun them from, it runs
 * everything and says why.
 *
 * @param options - Whether `--failed` was given, whether state is on, the recorded state, and the plan's files
 * @returns The files, whether this is a rerun of failures, and one line to print
 */
export function rerunPlan(options: {
  readonly wantFailed: boolean;
  readonly track: boolean;
  readonly recorded: FailedState | undefined;
  readonly run: readonly string[];
}): { files: readonly string[]; rerun: boolean; note?: string } {
  const { wantFailed, track, recorded, run } = options;
  const everything = (reason: string) => ({
    files: run,
    rerun: false,
    note: `--failed: ${reason}, running everything`,
  });
  if (!wantFailed) return { files: run, rerun: false };
  if (!track) return everything("CI is set and --failed is local only");
  if (recorded === undefined) return everything("no state recorded");
  if (recorded.failed === "unknown") return everything("the last failure named no file");
  const failed = new Set(recorded.failed);
  const files = run.filter((file) => failed.has(file));
  return {
    files,
    rerun: true,
    note:
      files.length === 0
        ? "--failed: no failed file is recorded, nothing to rerun"
        : `--failed: rerunning ${String(files.length)} files with --bail`,
  };
}

/** How often the primary's connection count is read while a shard runs. */
export const CONNECTION_SAMPLE_MS = 2_000;

/** A peak at or above this share of `max_connections` prints a warning. */
export const CONNECTION_WARN_SHARE = 0.7;

/** The highest connection count seen on the primary, and the limit it was read against. */
export type ConnectionPeak = {
  /** Client backends at the busiest sample. */
  readonly peak: number;
  /** `max_connections` of the primary. */
  readonly max: number;
  /** How many samples were read. */
  readonly samples: number;
};

/**
 * Whether a peak is close enough to the limit to warn about.
 *
 * @param result - From the sampler
 * @returns True at {@link CONNECTION_WARN_SHARE} of `max_connections` or more
 */
export function connectionPeakWarns(result: ConnectionPeak): boolean {
  return result.max > 0 && result.peak / result.max >= CONNECTION_WARN_SHARE;
}

/**
 * Markdown for the job summary, and the warning line when the peak is high.
 *
 * @param job - Heading, such as `Postgres 18 shard s3`
 * @param result - From the sampler, or undefined when no sample could be read
 * @returns The summary, its one-line form for the log, and the warning when the peak is high
 */
export function connectionPeakReport(
  job: string,
  result: ConnectionPeak | undefined,
): { readonly summary: string; readonly line: string; readonly warning: string | undefined } {
  const heading = `### Postgres connections: ${job}\n\n`;
  if (result === undefined || result.samples === 0) {
    const line = "no sample could be read from the primary";
    return { summary: `${heading}${line}.\n`, line, warning: undefined };
  }
  const share = Math.round((result.peak / result.max) * 100);
  const line = `peak ${String(result.peak)} of max_connections ${String(result.max)} (${String(share)}%)`;
  const summary =
    `${heading}${line}, ${String(result.samples)} samples every ${String(CONNECTION_SAMPLE_MS / 1000)} s. ` +
    "A spike shorter than that is not seen.\n";
  const warning = connectionPeakWarns(result)
    ? `Postgres connections reached ${String(share)}% of max_connections on ${job}: ${line}. ` +
      `The warning starts at ${String(CONNECTION_WARN_SHARE * 100)}%.`
    : undefined;
  return { summary, line, warning };
}

/**
 * Reads the primary's connection count every {@link CONNECTION_SAMPLE_MS} until stopped.
 *
 * One connection is opened first and kept, so a sample can still be read when the run has taken
 * every other slot. A sample that fails is skipped. The sampler never throws and never keeps the
 * process alive.
 *
 * @param url - `postgres://` URL of the primary
 * @returns `stop()` ends sampling and returns the peak, or undefined when nothing was read
 */
export async function sampleConnections(url: string): Promise<{
  stop(): Promise<ConnectionPeak | undefined>;
}> {
  let peak = 0;
  let max = 0;
  let samples = 0;
  let sql: Awaited<ReturnType<typeof openSampler>> | undefined;
  try {
    sql = await openSampler(url);
  } catch {
    return { stop: async () => undefined };
  }
  const connection = sql;
  let reading: Promise<void> = Promise.resolve();
  const read = async (): Promise<void> => {
    try {
      const [row] = await connection<{ used: number; max: number }[]>`
        select
          (select count(*)::int from pg_stat_activity where backend_type = 'client backend') as used,
          current_setting('max_connections')::int as max`;
      if (row === undefined) return;
      samples += 1;
      peak = Math.max(peak, row.used);
      max = row.max;
    } catch {
      // A read that fails is a missing sample, not a failed run.
    }
  };
  const tick = (): void => {
    reading = reading.then(read);
  };
  tick();
  const timer = setInterval(tick, CONNECTION_SAMPLE_MS);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await reading;
      await connection.end({ timeout: 2 }).catch(() => undefined);
      return samples === 0 ? undefined : { peak, max, samples };
    },
  };
}

async function openSampler(url: string) {
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, { max: 1, connect_timeout: 5, idle_timeout: 0, onnotice: () => {} });
  await sql`select 1`;
  return sql;
}

/**
 * Writes the connection summary to the job summary and the warning to stderr.
 *
 * @param job - Heading for the summary
 * @param result - From the sampler
 */
function reportConnections(job: string, result: ConnectionPeak | undefined): void {
  const { summary, line, warning } = connectionPeakReport(job, result);
  console.error(`[postgres-suite] connections: ${line}`);
  if (warning !== undefined) {
    // `::warning::` is a GitHub annotation; elsewhere it reads as a plain line.
    console.error(
      process.env.GITHUB_ACTIONS === "true" ? `::warning::${warning}` : `WARNING: ${warning}`,
    );
  }
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (target === undefined || target === "") return;
  try {
    appendFileSync(target, `${summary}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

/**
 * The shard's files, or every path when the suite is not sharded.
 *
 * @param root - Repository root
 * @param shard - Shard for this job, or undefined for every file
 * @returns A set of repository-root paths
 */
function shardFiles(
  root: string,
  shard: PostgresShard | undefined,
): ReadonlySet<string> | undefined {
  if (shard === undefined) return undefined;
  const group = postgresShards(root, discoverTestFiles(root)).groups.find(
    (item) => item.name === shard,
  );
  return new Set(group?.files ?? []);
}

/**
 * The files `--files` names.
 *
 * @param argv - `process.argv`
 * @returns The paths, or undefined when the flag is absent
 */
export function parseSuiteFiles(argv: readonly string[]): readonly string[] | undefined {
  const index = argv.indexOf("--files");
  if (index === -1) return undefined;
  const files = (argv[index + 1] ?? "").split(",").filter((file) => file !== "");
  if (files.length === 0) throw new Error("usage: --files <path>[,<path>]");
  return files;
}

/** Runs the time files once per zone, and fails after the last zone when any failed. */
async function runZones(root: string): Promise<number> {
  let code = 0;
  for (const zone of TZ_ZONES) {
    console.error(`[postgres-suite] time zone ${zone}`);
    const run = await runBunTest(root, TZ_FILES, { TZ: zone }, [], false);
    if (code === 0) code = run.code;
  }
  return code;
}

if (import.meta.main) {
  const root = repoRoot();
  if (process.argv.includes("--zones")) process.exit(await runZones(root));
  const named = parseSuiteFiles(process.argv);
  let shard: PostgresShard | undefined;
  try {
    shard = parsePostgresShard(process.argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const plan = postgresSuitePlan(root, postgresVersionFromEnv());
  const allowed = named === undefined ? shardFiles(root, shard) : new Set(named);
  const onShard = (file: string): boolean => allowed === undefined || allowed.has(file);
  const run = plan.run.filter(onShard);
  const known = plan.known.filter((item) => onShard(item.file));
  const excluded = plan.excluded.filter((item) => onShard(item.file));
  const shardLabel =
    named !== undefined ? " changed files" : shard === undefined ? "" : ` shard ${shard}`;
  console.error(
    `[postgres-suite] Postgres ${plan.version}${shardLabel}: ${String(run.length)} files, ${String(excluded.length)} excluded, ${String(known.length)} known failures`,
  );
  await preflightPostgres(run.length);
  for (const item of excluded) {
    console.error(`[postgres-suite] excluded ${item.file}: ${item.reason}`);
  }
  if (run.length === 0 && known.length === 0) {
    console.error("[postgres-suite] no files to run");
    process.exit(1);
  }
  const track = !cachesOff() && named === undefined;
  const wantFailed = process.argv.includes("--failed");
  const path = failedStatePath(root, plan.version, named === undefined ? shard : "files");
  const before = track ? readState(path, isFailedState) : undefined;
  const selected = rerunPlan({ wantFailed, track, recorded: before, run });
  if (selected.note !== undefined) console.error(`[postgres-suite] ${selected.note}`);
  if (selected.rerun && selected.files.length === 0) process.exit(0);
  const toRun = selected.files;
  const rerun = selected.rerun;
  const scratch = mkdtempSync(join(tmpdir(), "okm-postgres-skips-"));
  const skipFile = join(scratch, "skips");
  const childEnv = { OKM_POSTGRES_SKIP_FILE: skipFile };
  const connections = await sampleConnections(primaryUrl());
  const first =
    toRun.length === 0
      ? { code: 0, ran: [], failed: [] }
      : await runSteps(
          root,
          suiteSteps(toRun, shard !== undefined || named !== undefined),
          childEnv,
          rerun ? ["--bail"] : [],
          track,
        );
  let code = first.code;
  if (track) {
    writeState(path, {
      version: 1,
      failed: failedAfter(first, rerun ? toRun : []),
    } satisfies FailedState);
  }
  let unexpectedPass: string | undefined;
  if (code === 0 && !rerun) {
    for (const item of known) {
      console.error(`[postgres-suite] known failure ${item.file}: ${item.reason}`);
      const failed = await runBunTest(root, [item.file], childEnv, [], false);
      if (failed.code === 0) {
        unexpectedPass = item.file;
        code = 1;
        break;
      }
    }
  }
  reportConnections(`Postgres ${plan.version}${shardLabel}`, await connections.stop());
  const skipped = readSkipCount(skipFile);
  rmSync(scratch, { recursive: true, force: true });
  if (skipped > 0) console.error(`${String(skipped)} Postgres tests SKIPPED`);
  if (unexpectedPass !== undefined) {
    console.error(
      `[postgres-suite] ${unexpectedPass} passed on Postgres ${plan.version}. Remove it from POSTGRES_KNOWN_FAILURES.`,
    );
  }
  if (code === 0 && rerun) {
    console.error(
      `[postgres-suite] failed files pass: ${String(first.ran.length)} files, not a full pass (run the suite without --failed before a push)`,
    );
  }
  if (code !== 0) process.exit(code);
}
