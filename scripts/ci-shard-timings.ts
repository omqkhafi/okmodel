/**
 * Measured per-file test durations, for balancing CI shards.
 *
 * Two committed files in `tests/fixtures/ci-timings/` hold `{ "version": 1, "files": { path: ms } }`,
 * the format `bun test --timings` reads:
 *
 * - `postgres.json`: files that need Postgres, measured inside a Postgres suite shard on a real
 *   topology. `scripts/ci-postgres-shards.ts` deals those files by these times.
 * - `changed.json`: every file, measured with no database (a `test /` job). The `test / changed`
 *   shards pass it to `bun test --timings` so Bun balances `--shard` by it.
 *
 * A time comes from Bun's own `--update-timings` JSON. A CI job runs `bun test` with it, and
 * `scripts/ci-timings.ts` prints that file as one `okm-timings:` line in the job log, which a
 * refresh reads. The gap between two log groups is not a duration: with `--parallel` several files
 * run at once and their output arrives as each one ends. A refresh takes the median over several
 * runs. A run from before the line was printed has no times in it.
 *
 *   bun ./scripts/ci-shard-timings.ts refresh postgres --run 47828537768 --run 47824288913
 *   bun ./scripts/ci-shard-timings.ts refresh changed --run <Before release run id>
 *   bun ./scripts/ci-shard-timings.ts refresh postgres job1.log job2.log
 *
 * `--run` reads the finished jobs of a run with `gh api` (`--repo owner/name` when the checkout has
 * no GitHub remote; `--version 18` picks the Postgres major). Plain arguments are saved job logs, or
 * timings files a local `bun test --timings=<file> --update-timings` wrote (`*.json`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Which committed timings file. */
export type TimingKind = "postgres" | "changed";

/** Test file path (repository root, `/` separated) to milliseconds. */
export type Timings = ReadonlyMap<string, number>;

/** Where the committed timings live, from the repository root. */
export const TIMINGS_DIR = "tests/fixtures/ci-timings";

/**
 * The committed file for one kind.
 *
 * @param root - Repository root
 * @param kind - Which file
 * @returns Absolute path
 */
export function timingsPath(root: string, kind: TimingKind): string {
  return join(root, TIMINGS_DIR, `${kind}.json`);
}

/**
 * Reads Bun's timings format.
 *
 * @param text - JSON text
 * @returns The files and their milliseconds
 * @throws When the text is not `{ "version": 1, "files": { path: number } }`
 */
export function parseTimings(text: string): Timings {
  const payload: unknown = JSON.parse(text);
  const { version, files } = (payload ?? {}) as { version?: unknown; files?: unknown };
  if (version !== 1 || typeof files !== "object" || files === null) {
    throw new Error("timings file is not Bun version 1");
  }
  const timings = new Map<string, number>();
  for (const [file, ms] of Object.entries(files)) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      throw new Error(`timings file: ${file} is not a duration`);
    }
    timings.set(file, ms);
  }
  return timings;
}

/**
 * Reads a committed timings file. A file that is not there is empty: every file then weighs the
 * same, and the run still passes.
 *
 * @param root - Repository root
 * @param kind - Which file
 * @returns The timings
 * @throws When the file exists and is not valid
 */
export function readTimings(root: string, kind: TimingKind): Timings {
  const path = timingsPath(root, kind);
  return existsSync(path) ? parseTimings(readFileSync(path, "utf8")) : new Map();
}

/**
 * The text of a timings file: sorted, one file per line, whole milliseconds, so a refresh is a
 * readable diff.
 *
 * @param timings - Files and milliseconds
 * @returns JSON ending in a newline
 */
export function formatTimings(timings: Timings): string {
  const lines = [...timings]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([file, ms]) => `    ${JSON.stringify(file)}: ${String(Math.round(ms))}`);
  return `{\n  "version": 1,\n  "files": {\n${lines.join(",\n")}\n  }\n}\n`;
}

/** What starts the line a CI job prints its timings file on. */
export const TIMINGS_LINE = "okm-timings: ";

/**
 * The log line for a timings file's text.
 *
 * @param text - JSON `bun test --update-timings` wrote
 * @returns One line, without a newline
 * @throws When the text is not Bun's timings format
 */
export function timingsLine(text: string): string {
  parseTimings(text);
  return `${TIMINGS_LINE}${JSON.stringify(JSON.parse(text))}`;
}

/**
 * Per-file durations in a job log: every {@link TIMINGS_LINE} line.
 *
 * @param log - The text of a job log
 * @returns File to milliseconds, empty when the log has no such line. A file named twice keeps its
 * longer time
 */
export function durationsFromLog(log: string): Map<string, number> {
  const durations = new Map<string, number>();
  for (const line of log.split("\n")) {
    const json = /(?:^\uFEFF?|Z )okm-timings: (\{.*\})\s*$/.exec(line)?.[1];
    if (json === undefined) continue;
    for (const [file, ms] of parseTimings(json)) {
      durations.set(file, Math.max(durations.get(file) ?? 0, ms));
    }
  }
  return durations;
}

/**
 * The middle value, or the mean of the two middle values.
 *
 * @param values - At least one number
 * @returns The median
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("median of nothing");
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  const low = sorted[mid - 1] ?? 0;
  const high = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? high : (low + high) / 2;
}

/**
 * A new timings file from fresh samples.
 *
 * A file with samples gets their median. A file with none keeps what the old file had. A file that
 * is no longer in the repository is dropped.
 *
 * @param previous - The committed timings
 * @param samples - One map per measured job or run
 * @param exists - Whether a path is still a test file in the repository
 * @returns The timings to commit
 */
export function refreshTimings(
  previous: Timings,
  samples: readonly ReadonlyMap<string, number>[],
  exists: (file: string) => boolean,
): Timings {
  const seen = new Map<string, number[]>();
  for (const sample of samples) {
    for (const [file, ms] of sample) seen.set(file, [...(seen.get(file) ?? []), ms]);
  }
  const next = new Map<string, number>();
  for (const [file, ms] of previous) if (exists(file)) next.set(file, ms);
  for (const [file, values] of seen) if (exists(file)) next.set(file, Math.round(median(values)));
  return next;
}

/**
 * Files with no entry in the timings.
 *
 * @param files - Test files a job will run
 * @param timings - Committed timings
 * @returns The files with no timing, in input order
 */
export function missingTimings(files: readonly string[], timings: Timings): readonly string[] {
  return files.filter((file) => !timings.has(file));
}

/**
 * The weight the files that have no timing get: the median of the files that do.
 *
 * @param files - Files being dealt
 * @param timings - Committed timings
 * @returns The median over `files` with a timing, or 1 when none has one
 */
export function medianWeight(files: readonly string[], timings: Timings): number {
  const known = files.flatMap((file) => {
    const ms = timings.get(file);
    return ms === undefined ? [] : [ms];
  });
  return known.length === 0 ? 1 : median(known);
}

/**
 * Markdown for a job summary: the files that ran with the median weight.
 *
 * @param job - Job name for the heading
 * @param missing - From {@link missingTimings}
 * @param weight - The weight they were given, in milliseconds
 * @returns Markdown, empty when nothing is missing
 */
export function missingSummary(job: string, missing: readonly string[], weight: number): string {
  if (missing.length === 0) return "";
  const list = missing.map((file) => `- \`${file}\``).join("\n");
  return `### Files with no timing: ${job}\n\nDealt with the median weight (${(weight / 1000).toFixed(1)} s). Refresh with \`bun ./scripts/ci-shard-timings.ts refresh\`.\n\n${list}\n`;
}

type GhJob = { readonly id: number; readonly name: string; readonly conclusion: string | null };

function gh(args: readonly string[]): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = Bun.spawnSync(["gh", ...args], { stderr: "pipe" });
    const text = result.stdout.toString();
    // The log host answers 503 "ServerBusy" under load. Retry, then give up with the reason.
    if (result.exitCode === 0 && !text.includes("<Error>")) return text;
    if (attempt === 4) throw new Error(`gh ${args.join(" ")}: ${result.stderr.toString().trim()}`);
    Bun.sleepSync(3000 * (attempt + 1));
  }
  throw new Error("unreachable");
}

/**
 * The finished jobs of one run that carry timings of a kind.
 *
 * @param repo - `owner/name`
 * @param run - Workflow run id
 * @param kind - Which timings file is being refreshed
 * @param version - Postgres major for the `postgres` kind
 * @returns Job ids and names
 */
function runJobs(repo: string, run: string, kind: TimingKind, version: string): readonly GhJob[] {
  const jobs: GhJob[] = [];
  for (let page = 1; ; page += 1) {
    const body = JSON.parse(
      gh(["api", `repos/${repo}/actions/runs/${run}/jobs?per_page=50&page=${String(page)}`]),
    ) as { jobs: GhJob[] };
    jobs.push(...body.jobs);
    if (body.jobs.length < 50) break;
  }
  const wanted =
    kind === "postgres"
      ? new RegExp(`^suite / ${version} / \\S+$`)
      : /^test \/ (?:changed \(\d+\/\d+\)|[a-z][\w -]*)$/;
  return jobs.filter((job) => job.conclusion === "success" && wanted.test(job.name));
}

function repoFromOrigin(): string {
  const url = Bun.spawnSync(["git", "config", "remote.origin.url"]).stdout.toString().trim();
  const match = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(url);
  if (match?.[1] === undefined) throw new Error("no GitHub remote: pass --repo owner/name");
  return match[1];
}

function optionValues(argv: readonly string[], name: string): readonly string[] {
  return argv.flatMap((arg, index) => (arg === name ? [argv[index + 1] ?? ""] : []));
}

if (import.meta.main) {
  const [command, kind, ...rest] = process.argv.slice(2);
  if (command !== "refresh" || (kind !== "postgres" && kind !== "changed")) {
    console.error(
      "usage: bun ./scripts/ci-shard-timings.ts refresh <postgres|changed> (--run <id>... | <log>...)",
    );
    process.exit(1);
  }
  const { repoRoot } = await import("./root.js");
  const root = repoRoot();
  const runs = optionValues(rest, "--run");
  const logs: string[] = [];
  const flags = new Set(["--run", "--repo", "--version"]);
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (flags.has(arg)) index += 1;
    else logs.push(arg);
  }
  const samples: ReadonlyMap<string, number>[] = logs.map((path) => {
    const text = readFileSync(path, "utf8");
    return path.endsWith(".json") ? parseTimings(text) : durationsFromLog(text);
  });
  if (runs.length > 0) {
    const repo =
      optionValues(rest, "--repo")[0] ?? process.env.GITHUB_REPOSITORY ?? repoFromOrigin();
    const version = optionValues(rest, "--version")[0] ?? "18";
    for (const run of runs) {
      for (const job of runJobs(repo, run, kind, version)) {
        samples.push(
          durationsFromLog(gh(["api", `repos/${repo}/actions/jobs/${String(job.id)}/logs`])),
        );
        console.error(`read ${job.name} of run ${run}`);
      }
    }
  }
  if (samples.length === 0) {
    console.error("no job logs: pass --run <id> or log files");
    process.exit(1);
  }
  if (samples.every((sample) => sample.size === 0)) {
    console.error(`no ${TIMINGS_LINE.trim()} line in these logs: the runs are older than the line`);
    process.exit(1);
  }
  const next = refreshTimings(readTimings(root, kind), samples, (file) =>
    existsSync(join(root, file)),
  );
  writeFileSync(timingsPath(root, kind), formatTimings(next));
  console.error(`${kind}: ${String(next.size)} files from ${String(samples.length)} job logs`);
}
