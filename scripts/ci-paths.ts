/**
 * Decides what a pull request runs inside `gate / check`: which test files, in how many jobs, and
 * which other jobs. A check is chosen by what the change affects
 * (decision:a-pull-request-runs-the-areas-it-touches). `bun run test:affected` runs the same plan
 * locally.
 *
 *   bun ./scripts/ci-paths.ts --base <sha> --head <sha> [--labels '["ci: full"]']
 *
 * Writes one line per {@link CiPlan} key to `GITHUB_OUTPUT` when that file is set, prints the same
 * lines, and writes to the job summary one table of what runs and why, then what does not.
 *
 * The test files come from `scripts/ci-select.ts` and the map in `scripts/ci-areas.ts`: the core,
 * the areas that own a changed file, the changed test files, and the test files that import a
 * changed module. The `ci: full` label runs every test file and every job.
 *
 * Every changed path is on one of two lists. {@link STARTS_NOTHING} starts no job. A path under
 * {@link RULED} starts what the functions below say. A path on neither list, one of
 * {@link EVERYTHING}, or a manifest change this cannot place starts every kind of job once, with
 * the core tests. `package.json` and `bun.lock` are read by content (`scripts/ci-manifest.ts`).
 *
 * - `testjobs`: the matrix of `test / selected`, the files that need no database.
 * - `pgjobs`: the matrix of `postgres / 18`, one job for each two minutes or so of selected tests.
 * - `full`: the `ci: full` label. The Postgres files then run in the suite's shards.
 * - `floors`: a JSON list of `{driver, version}`. See {@link floorPlan}.
 * - `lifecycle`: the migration lifecycle property: the planner, apply, and `tests/lifecycle`.
 * - `site`: the site tests. `site/`, what they read outside it (`scripts/site-reads.ts`), and
 *   `exports`, `version`, `description`, or `license` in `package.json`.
 * - `docscode`: `docs code`. The built package, the handbook pages, the check, or `exports`.
 * - `examples`: the framework examples. `examples/`, Frameworks pages, and the modules they use.
 * - `pooler`: the PgBouncer job: its area or one of its files.
 * - `pack`: the packed-tarball check. `files`, `bin`, `exports`, or the build.
 * - `docsloop`: the docs loop, over the changed pages and the pages of the changed areas
 *   (`docspages`), in the jobs of `docsshards`.
 * - `bench`: the `packages/bench` suites whose hot path the diff touches. Report only.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { AREAS, handbookPages, matches, type Area } from "./ci-areas.js";
import { FLOOR_DRIVERS, FLOOR_ENTRIES, type FloorEntry } from "./ci-driver-floor.js";
import { isManifest, lockedVersion, manifestEffect, type ManifestText } from "./ci-manifest.js";
import { SHARD_WORKERS, postgresTestFiles } from "./ci-postgres-shards.js";
import { selectTests, type Selected, type Selection } from "./ci-select.js";
import { medianWeight, readTimings, type Timings } from "./ci-shard-timings.js";
import { docsLoopInputs, importClosure } from "./docs-loop-cache.js";
import { docsPrograms } from "./docs-shard.js";
import { suitesFor } from "./perf-suites.js";
import { POSTGRES_EXCLUSIONS } from "./postgres-exclusions.js";
import { splitSerialLane } from "./postgres-serial-lane.js";
import { TZ_FILES, discoverTestFiles } from "./postgres-suite.js";
import { repoRoot } from "./root.js";
import { SITE_READS } from "./site-reads.js";

/** The label that runs everything. The pull request body says why. */
export const FULL_LABEL = "ci: full";

/** Files that say how Postgres files run. A change to one runs the core on them. */
export const SUITE_DEFINITION: ReadonlySet<string> = new Set([
  ".github/actions/download-dist/action.yml",
  ".github/workflows/postgres-suite.yml",
  "scripts/ci-postgres-shards.ts",
  "scripts/postgres-exclusions.ts",
  "scripts/postgres-serial-lane.ts",
  "scripts/postgres-suite.ts",
]);

/** Paths that start no job. A trailing `/` is the whole directory. */
export const STARTS_NOTHING: readonly string[] = [
  ".agents/",
  ".attw.json",
  ".claude/",
  ".cursor/",
  ".editorconfig",
  ".gitattributes",
  ".github/CODEOWNERS",
  ".github/ISSUE_TEMPLATE/",
  ".github/dependabot.yml",
  ".github/labeler.yml",
  ".github/pull_request_template.md",
  ".github/release.yml",
  ".github/workflows/after-merge.yml",
  ".github/workflows/deploy-vercel.yml",
  ".github/workflows/github-action.yml",
  ".github/workflows/postgres-tarball.yml",
  ".github/workflows/pr-meta.yml",
  ".github/workflows/release.yml",
  ".github/workflows/site.yml",
  ".github/workflows/windows.yml",
  ".gitignore",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  ".vscode/",
  "AGENTS.md",
  "CLAUDE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "PERF.md",
  "SECURITY.md",
];

/** Paths whose jobs the rules below choose. */
export const RULED: readonly string[] = [
  ".github/actions/download-dist/",
  ".github/actions/migrate/",
  ".github/workflows/postgres-suite.yml",
  "LICENSE",
  "README.md",
  "bun.lock",
  "changelog.md",
  "docs/",
  "examples/",
  "fixtures/",
  "package.json",
  "packages/",
  "schemas/",
  "scripts/",
  "site/",
  "skills/",
  "src/",
  "tests/",
];

/** Paths every job depends on. */
export const EVERYTHING: readonly string[] = [
  ".bun-version",
  ".github/actions/postgres-up/",
  ".github/actions/setup-bun/",
  ".github/workflows/ci.yml",
  "bunfig.toml",
  "tsconfig.build.json",
  "tsconfig.json",
];

/**
 * The `paths` of `.github/workflows/github-action.yml`, which runs `dogfood / migrate plan`
 * outside the gate. `ci-paths.test.ts` holds the two equal.
 */
export const DOGFOOD_PATHS: readonly string[] = [
  ".github/actions/migrate/**",
  "fixtures/github-action/**",
  "src/contracts/**",
  "src/dialects/**",
  "src/tooling/**",
];

/**
 * Whether a list holds a path.
 *
 * @param list - Files, and directories that end in `/`
 * @param path - Path from the repository root
 * @returns True when the path is an entry or under one
 */
export function listed(list: readonly string[], path: string): boolean {
  return list.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
}

/** Test files the pooler job runs: they need PgBouncer, and skip without it. */
export const POOLER_FILES: readonly string[] = [
  "tests/pooler-namespace-pg.test.ts",
  "tests/pooler-search-path-pg.test.ts",
  "tests/pooler-service-pg.test.ts",
  "tests/pull-pooler-pg.test.ts",
  "tests/view-refresh-pooler-pg.test.ts",
];

/** Test files `lifecycle / 18` runs, with its own settings. */
export const LIFECYCLE_FILES: readonly string[] = [
  "tests/lifecycle/creator-scratch-pg.test.ts",
  "tests/lifecycle/lifecycle-pg.test.ts",
];

/** The adapter modules of each floor driver. Their import closures are the driver's own files. */
const ADAPTER_ENTRIES: Readonly<Record<string, readonly string[]>> = {
  postgres: ["postgresjs.ts", "postgres-extra.ts"],
  pg: ["nodepostgres.ts", "nodepostgres-extra.ts"],
  neon: ["neon.ts", "neon-extra.ts", "neon-http.ts"],
  pglite: [
    "pglite.ts",
    "pglite-boot.ts",
    "pglite-pgvector.ts",
    "pglite-template.ts",
    "pglite-wire.ts",
  ],
};

/** Bun SQL has no floor job, so a file only it loads starts none. */
const BUN_ADAPTER = /^src\/adapters\/pg\/bun[^/]*\.ts$/;

/**
 * The drivers whose floors a diff can change: its own adapter files, an adapter file every driver
 * shares, or a harness file its suites import. A file this cannot trace counts for all of them.
 *
 * @param root - Repository root
 * @param paths - Changed paths
 * @returns Keys of `FLOOR_DRIVERS`
 */
export function floorDrivers(root: string, paths: readonly string[]): ReadonlySet<string> {
  const names = Object.keys(FLOOR_DRIVERS);
  const relative = (files: readonly string[]): ReadonlySet<string> =>
    new Set(importClosure(root, files).map((file) => file.slice(root.length + 1)));
  const closures = new Map(
    names.map((name) => {
      const driver = FLOOR_DRIVERS[name]!;
      return [
        name,
        {
          adapters: relative(
            (ADAPTER_ENTRIES[name] ?? []).map((file) => `src/adapters/pg/${file}`),
          ),
          suites: relative([...driver.shared, ...driver.own]),
        },
      ] as const;
    }),
  );
  const drivers = new Set<string>();
  const all = (): void => {
    for (const name of names) drivers.add(name);
  };
  for (const path of paths) {
    if (path === "scripts/ci-driver-floor.ts" || path === ".github/workflows/postgres-suite.yml") {
      all();
    } else if (path.startsWith("src/adapters/") && path.endsWith(".ts")) {
      const owners = names.filter((name) => closures.get(name)!.adapters.has(path));
      if (owners.length > 0) for (const name of owners) drivers.add(name);
      else if (!BUN_ADAPTER.test(path) || !existsSync(join(root, path))) all();
    } else if (path.startsWith("packages/harness/") && !isManifest(path)) {
      // The compose files and a deleted module are in no import closure.
      if (!path.endsWith(".ts") || !existsSync(join(root, path))) all();
      for (const name of names) if (closures.get(name)!.suites.has(path)) drivers.add(name);
    }
  }
  return drivers;
}

/** What {@link floorPlan} leaves out, and why. */
export interface SkippedFloor extends FloorEntry {
  readonly reason: string;
}

/**
 * The floor jobs a pull request runs.
 *
 * When the suite runs, a version equal to the locked one is left out: the suite runs it. Without
 * the suite nothing else does, so it stays. `latest` is compared as the registry resolves it, and
 * is kept when the registry did not answer.
 *
 * @param input - The drivers the diff can change, whether the suite runs, the text of `bun.lock`,
 *   and the newest release of each driver package
 * @returns The jobs to run, and the ones left out
 */
export function floorPlan(input: {
  readonly drivers: ReadonlySet<string>;
  readonly suite: boolean;
  readonly lock: string;
  readonly latest: Readonly<Record<string, string>>;
}): { readonly run: readonly FloorEntry[]; readonly skipped: readonly SkippedFloor[] } {
  const run: FloorEntry[] = [];
  const skipped: SkippedFloor[] = [];
  for (const entry of FLOOR_ENTRIES) {
    const pkg = FLOOR_DRIVERS[entry.driver]!.pkg;
    const version = entry.version === "latest" ? input.latest[pkg] : entry.version;
    if (!input.drivers.has(entry.driver)) {
      skipped.push({ ...entry, reason: "no file of this driver changed" });
    } else if (input.suite && version !== undefined && version === lockedVersion(input.lock, pkg)) {
      skipped.push({ ...entry, reason: `${version} is the locked version, which the suite runs` });
    } else run.push(entry);
  }
  return { run, skipped };
}

/**
 * Whether a pull request runs the site tests inside `gate / check`.
 *
 * The paths are `site/` and what the tests read outside it (`SITE_READS`). `package.json` is read
 * by content (`ciPlan`). The Site workflow is not a required check and does not run them.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is one the tests read
 */
export function siteTestsRelevant(paths: readonly string[]): boolean {
  return paths.some((path) => path.startsWith("site/") || listed(SITE_READS, path));
}

/**
 * What `docs code` type-checks: the handbook pages against the package built from `src/`, leaving
 * out the fences of the readme examples. A change to `exports` starts it too (`ciPlan`).
 */
export const DOCS_CODE_INPUTS: readonly string[] = [
  "site/content/docs/",
  "site/lib/markdown-source.ts",
  "site/lib/repo.ts",
  "site/scripts/docs-code.site-test.ts",
  "site/scripts/docs-code.ts",
  "src/",
  "tests/fixtures/readme-examples.md",
];

/**
 * Whether a pull request runs `docs code` inside `gate / check`.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is one of `DOCS_CODE_INPUTS`
 */
export function docsCodeRelevant(paths: readonly string[]): boolean {
  return paths.some((path) => listed(DOCS_CODE_INPUTS, path));
}

/** Hubs every example loads. The areas with `examples` own the rest. */
const EXAMPLE_HUBS: readonly string[] = [
  "examples/**",
  "site/content/docs/frameworks/**",
  "scripts/examples-test.ts",
  "src/runtime/client.ts",
  "src/dialects/pg/index.ts",
];

/**
 * Whether a pull request runs the framework examples inside `gate / check`.
 *
 * @param paths - Paths from the repository root
 * @returns True for the examples, the Frameworks pages, and the modules they use
 */
export function examplesRelevant(paths: readonly string[]): boolean {
  const used = AREAS.filter((area) => area.examples === true).flatMap((area) => area.owns);
  return paths.some((path) => matches([...EXAMPLE_HUBS, ...used], path));
}

/** What the tarball is built by. `files`, `bin`, and `exports` are read from the manifest. */
const PACK_PATHS: readonly string[] = [
  "scripts/{write-bin-wrappers,packed-check,strip-workspaces,docs-pack}.ts",
  "tsconfig.build.json",
  "packages/harness/src/driver-*.ts",
  "src/tooling/{cli,driver-test,driver-report}.ts",
];

/**
 * Whether a pull request installs the packed tarball inside `gate / check`. The file list of the
 * pack is `bun run pack-contract` in `static`, on every pull request.
 *
 * @param paths - Paths from the repository root
 * @returns True when a path is part of the build of the tarball
 */
export function packRelevant(paths: readonly string[]): boolean {
  return paths.some((path) => matches(PACK_PATHS, path));
}

/** Handbook pages the docs loop runs. */
const HANDBOOK_PAGES = "site/content/docs/";

/** Whether a diff changes the docs loop itself, so every page has to run. */
function loopChanged(root: string, paths: readonly string[]): boolean {
  const { directories, files } = docsLoopInputs(root);
  return paths.some(
    (path) =>
      !isManifest(path) &&
      !path.startsWith(HANDBOOK_PAGES) &&
      !path.startsWith("src/") &&
      (files.includes(path) || directories.some((directory) => path.startsWith(`${directory}/`))),
  );
}

/**
 * The pages the docs loop runs: the ones the diff changes, and the ones about a changed area.
 *
 * @param root - Repository root
 * @param paths - Changed paths
 * @param areas - Areas that own a changed path
 * @returns Page paths for `OKM_DOCS_PAGE`, empty when the loop does not run, or undefined when
 *   the whole loop has to run
 */
export function docsLoopPages(
  root: string,
  paths: readonly string[],
  areas: readonly Area[] = [],
): readonly string[] | undefined {
  if (loopChanged(root, paths)) return undefined;
  const patterns = areas.flatMap((area) => area.pages ?? []);
  const changed = new Set(changedHandbookPages(paths));
  return handbookPages(root).filter((page) => changed.has(page) || matches(patterns, page));
}

/**
 * The handbook pages in a diff.
 *
 * @param paths - Changed paths
 * @returns Page paths from the handbook root
 */
export function changedHandbookPages(paths: readonly string[]): readonly string[] {
  return paths
    .filter((path) => path.startsWith(HANDBOOK_PAGES) && path.endsWith(".mdx"))
    .map((path) => path.slice(HANDBOOK_PAGES.length));
}

/**
 * File list from `git diff --name-only base...head` (the merge-base range).
 *
 * @param root - Repository root
 * @param base - Base commit
 * @param head - Head commit
 * @returns Paths, without blanks
 */
export function diffPaths(root: string, base: string, head: string): readonly string[] {
  // Without rename detection a moved file is its old path and its new one.
  const proc = Bun.spawnSync(["git", "diff", "--name-only", "--no-renames", `${base}...${head}`], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(proc.stderr.toString().trim() || "git diff failed");
  }
  return proc.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** One job of the `test / selected` matrix. */
export interface TestJob {
  readonly shard: string;
  /** Comma-separated test files. */
  readonly files: string;
}

/** One job of the `postgres / 18` matrix. */
export interface PgJob {
  readonly shard: string;
  readonly files: string;
  /** Whether this job also runs the time files in two zones. */
  readonly zones: boolean;
}

/** What a diff runs. The keys are the outputs of the `changes / filter` job. */
export interface CiPlan {
  /** JSON list of {@link TestJob}. */
  readonly testjobs: string;
  /** JSON list of {@link PgJob}. `[]` runs none. */
  readonly pgjobs: string;
  readonly full: boolean;
  /** JSON list of `{driver, version}`. `[]` runs no floor job. */
  readonly floors: string;
  readonly lifecycle: boolean;
  readonly site: boolean;
  readonly docscode: boolean;
  readonly examples: boolean;
  readonly pooler: boolean;
  readonly pack: boolean;
  readonly docsloop: boolean;
  /** Comma-separated pages for `OKM_DOCS_PAGE`. Empty runs every page. */
  readonly docspages: string;
  /** JSON list of `OKM_DOCS_SHARD` values. */
  readonly docsshards: string;
  /** Comma-separated bench suite ids. Report only, not part of the gate. */
  readonly bench: string;
}

/** What a plan reads besides the path list. */
export interface PlanContext {
  /** Content of each changed manifest. One that is missing starts every job. */
  readonly manifests?: Readonly<Record<string, ManifestText>>;
  /** The newest release of each driver package, as far as the registry answered. */
  readonly latest?: Readonly<Record<string, string>>;
  /** Labels of the pull request. */
  readonly labels?: readonly string[];
  readonly root?: string;
}

/** A row of the summary table. */
export interface ReportRow extends Selected {
  /** Seconds the committed timings give its files. */
  readonly seconds: number;
}

/** A plan, what it selected, and one line per job it skips. */
export interface PlanReport {
  readonly plan: CiPlan;
  readonly rows: readonly ReportRow[];
  readonly skipped: readonly string[];
}

/** Seconds of tests one Postgres job takes on, and the most jobs a selection gets. */
export const PG_JOB_SECONDS = 110;
const PG_JOBS_MAX = 6;
/** Seconds of files without a database one `test / selected` job takes on: it has four cores. */
const PLAIN_JOB_SECONDS = 360;
const PLAIN_JOBS_MAX = 3;

/** Handbook programs one docs loop job takes on. */
const PROGRAMS_PER_JOB = 200;

function programCount(root: string, pages: readonly string[]): number {
  const only = new Set(pages);
  return docsPrograms(join(root, "site/content/docs")).filter((item) => only.has(item.rel)).length;
}

interface Weights {
  readonly of: (file: string) => number;
}

/** Milliseconds by the committed timings. A file with no time weighs the median. */
function weights(timings: Timings): Weights {
  const median = medianWeight([...timings.keys()], timings);
  return { of: (file) => timings.get(file) ?? median };
}

/** Deals files to `count` jobs, longest first, each to the job with the least so far. */
function deal(
  files: readonly string[],
  count: number,
  cost: (file: string) => number,
): readonly (readonly string[])[] {
  const jobs = Array.from({ length: count }, () => ({ total: 0, files: [] as string[] }));
  for (const file of [...files].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))) {
    const job = jobs.reduce((least, next) => (next.total < least.total ? next : least));
    job.total += cost(file);
    job.files.push(file);
  }
  return jobs.map((job) => job.files.sort()).filter((job) => job.length > 0);
}

const jobCount = (milliseconds: number, seconds: number, most: number): number =>
  Math.min(most, Math.max(1, Math.ceil(milliseconds / 1000 / seconds)));

/** The wall time a Postgres job takes for a file: a lane file runs alone, others two at a time. */
function pgCost(root: string): (file: string) => number {
  const time = weights(readTimings(root, "postgres"));
  return (file) =>
    splitSerialLane([file]).serial.length > 0 ? time.of(file) : time.of(file) / SHARD_WORKERS;
}

function pgJobs(root: string, files: readonly string[]): readonly PgJob[] {
  if (files.length === 0) return [];
  const cost = pgCost(root);
  const total = files.reduce((sum, file) => sum + cost(file), 0);
  const dealt = deal(files, jobCount(total, PG_JOB_SECONDS, PG_JOBS_MAX), cost);
  const zoned = dealt.findIndex((job) =>
    job.some((file) => (TZ_FILES as readonly string[]).includes(file)),
  );
  return dealt.map((job, at) => ({
    shard: `${String(at + 1)}/${String(dealt.length)}`,
    files: job.join(","),
    zones: at === zoned,
  }));
}

function testJobs(root: string, files: readonly string[]): readonly TestJob[] {
  if (files.length === 0) return [];
  const time = weights(readTimings(root, "changed"));
  const total = files.reduce((sum, file) => sum + time.of(file), 0);
  const dealt = deal(files, jobCount(total, PLAIN_JOB_SECONDS, PLAIN_JOBS_MAX), time.of);
  return dealt.map((job, at) => ({
    shard: `${String(at + 1)}/${String(dealt.length)}`,
    files: job.join(","),
  }));
}

/** Seconds of each row, each file by the timings of the job that runs it. */
function timedRows(
  root: string,
  rows: readonly Selected[],
  postgres: ReadonlySet<string>,
): readonly ReportRow[] {
  const pg = weights(readTimings(root, "postgres"));
  const plain = weights(readTimings(root, "changed"));
  return rows.map((row) => ({
    ...row,
    seconds:
      row.files.reduce((sum, file) => sum + (postgres.has(file) ? pg : plain).of(file), 0) / 1000,
  }));
}

/**
 * The plan for one diff, with what it selected and the reason for each skipped job.
 *
 * @param paths - Paths from the repository root
 * @param context - What the plan reads besides the paths
 * @returns The plan, the table rows, and the skip lines
 */
export function planReport(paths: readonly string[], context: PlanContext = {}): PlanReport {
  const root = context.root ?? repoRoot();
  const full = context.labels?.includes(FULL_LABEL) === true;
  const live = paths.filter((path) => !listed(STARTS_NOTHING, path));
  const manifest = manifestEffect(live.filter(isManifest), context.manifests ?? {});
  const files = live.filter((path) => !isManifest(path));
  const everything =
    manifest.everything || files.some((path) => listed(EVERYTHING, path) || !listed(RULED, path));

  const tests = discoverTestFiles(root);
  const extra = new Map<string, string>();
  for (const driver of manifest.locked) {
    extra.set(driver === "pg" ? "driver-pg" : `driver-${driver}`, "another locked driver version");
  }
  if (manifest.exports || manifest.pack) extra.set("package", "files, bin, or exports changed");
  const core =
    everything ||
    manifest.locked.size > 0 ||
    files.some(
      (path) =>
        path.startsWith("src/") ||
        path.startsWith("packages/harness/") ||
        SUITE_DEFINITION.has(path),
    );
  const selection: Selection = full
    ? {
        rows: [{ name: "full", why: `label ${FULL_LABEL}`, files: tests }],
        areas: AREAS,
        files: tests,
        crossCutting: [],
      }
    : selectTests(files, { root, tests, core, extra });

  const excluded = new Set(POSTGRES_EXCLUSIONS.map((item) => item.file));
  const runnable = selection.files.filter((file) => !excluded.has(file));
  const owns = (flag: "lifecycle" | "pooler"): boolean =>
    selection.areas.some((area) => area[flag] === true);
  const lifecycle =
    everything || full || owns("lifecycle") || runnable.some((f) => LIFECYCLE_FILES.includes(f));
  const pooler =
    everything || full || owns("pooler") || runnable.some((f) => POOLER_FILES.includes(f));
  const postgres = new Set(postgresTestFiles(root, tests));
  for (const file of POOLER_FILES) postgres.add(file);
  // The lifecycle and PgBouncer files run in the jobs that have what they need.
  const pgFiles = full
    ? []
    : runnable.filter(
        (file) =>
          postgres.has(file) &&
          !(lifecycle && LIFECYCLE_FILES.includes(file)) &&
          !(pooler && POOLER_FILES.includes(file)),
      );
  const cross = new Set(selection.crossCutting);
  // The cross-cutting group runs without a database, whatever a file of it would do with one.
  const plainFiles = [
    ...new Set([...runnable.filter((file) => !postgres.has(file)), ...cross]),
  ].sort();

  const site = everything || full || manifest.exports || manifest.identity;
  const loop = full ? [] : docsLoopPages(root, files, everything ? [] : selection.areas);
  const whole = everything || loop === undefined;
  // The suite holds the loop.
  const docsloop = !full && (whole || loop.length > 0);
  const docsshards = !docsloop
    ? []
    : whole || programCount(root, loop) > PROGRAMS_PER_JOB
      ? ["1/2", "2/2"]
      : ["1/1"];
  const drivers =
    full || (everything && files.includes(".github/workflows/ci.yml"))
      ? new Set(Object.keys(FLOOR_DRIVERS))
      : new Set([...floorDrivers(root, files), ...manifest.drivers]);
  const floors = floorPlan({
    drivers,
    suite: full,
    // The head's lockfile: the diff's when it changes it.
    lock: context.manifests?.["bun.lock"]?.after ?? readFileSync(join(root, "bun.lock"), "utf8"),
    latest: context.latest ?? {},
  });
  const testjobs = testJobs(root, plainFiles);
  const pgjobs = pgJobs(root, pgFiles);
  const plan: CiPlan = {
    testjobs: JSON.stringify(testjobs),
    pgjobs: JSON.stringify(pgjobs),
    full,
    floors: JSON.stringify(floors.run),
    lifecycle,
    site: site || siteTestsRelevant(files),
    docscode: everything || full || manifest.exports || docsCodeRelevant(files),
    examples: everything || full || examplesRelevant(files),
    pooler,
    pack: everything || full || manifest.pack || packRelevant(files),
    docsloop,
    docspages: docsloop && !whole ? loop.join(",") : "",
    docsshards: JSON.stringify(docsshards),
    bench: suitesFor(paths).join(","),
  };

  const rows = [...timedRows(root, selection.rows, postgres)];
  if (cross.size > 0) {
    rows.push(
      ...timedRows(
        root,
        [{ name: "cross-cutting", why: "the diff can change what they check", files: [...cross] }],
        new Set(),
      ),
    );
  }

  const skipped: string[] = [];
  const skip = (ran: boolean, job: string, reason: string): void => {
    if (!ran) skipped.push(`${job}: ${reason}`);
  };
  const off = AREAS.filter((area) => !selection.areas.includes(area)).map((area) => area.name);
  skip(off.length === 0, "areas", `not touched: ${off.join(", ")}`);
  skip(full, "suite / 18 (every shard)", `no \`${FULL_LABEL}\` label`);
  skip(testjobs.length > 0, "test / selected", "no file without a database was selected");
  skip(full || pgjobs.length > 0, "postgres / 18", "no Postgres test file was selected");
  if (drivers.size === 0) skip(false, "floor / *", "no adapter or harness file of a driver");
  else {
    for (const item of floors.skipped) {
      skip(false, `floor / ${item.driver} ${item.version}`, item.reason);
    }
  }
  skip(lifecycle, "lifecycle / 18", "no planner, apply, or tests/lifecycle change");
  skip(plan.site, "site / tests", "nothing the site tests read changed");
  skip(plan.docscode, "docs code", "no src/, handbook page, docs code check, or exports change");
  skip(plan.examples, "framework examples", "nothing an example uses changed");
  skip(pooler, "pooler / 18", "no change to named statements or the pooler");
  skip(plan.pack, "package / tarball", "no files, bin, exports, or build change");
  skip(
    docsloop,
    "docs loop / 18",
    full ? "the suite runs the loop" : "no changed page and no page of a changed area",
  );
  skip(plan.bench !== "", "perf / bench", "no hot path of PERF.md");
  skip(
    live.some((path) => DOGFOOD_PATHS.some((glob) => path.startsWith(glob.slice(0, -2)))),
    "dogfood / migrate plan",
    "no tooling, dialect, contracts, or migrate action path",
  );
  return { plan, rows, skipped };
}

/**
 * The job summary: one table of what runs and why, then what does not.
 *
 * @param report - A plan report
 * @returns Markdown
 */
export function formatReport(report: PlanReport): string {
  const jobs = (value: string): number => (JSON.parse(value) as unknown[]).length;
  const lines = [
    "### What runs",
    "",
    "| area | why it is on | files | seconds |",
    "| --- | --- | ---: | ---: |",
    ...report.rows.map(
      (row) =>
        `| ${row.name} | ${row.why} | ${String(row.files.length)} | ${row.seconds.toFixed(0)} |`,
    ),
    "",
    `Jobs: test / selected ${String(jobs(report.plan.testjobs))}, postgres / 18 ${String(jobs(report.plan.pgjobs))}.` +
      " Seconds are the committed timings, one file after another.",
    "",
    "### What does not run",
    "",
    ...report.skipped.map((line) => `- ${line}`),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * The plan for one diff. CI writes it to `GITHUB_OUTPUT` and `pr:check` runs it.
 *
 * @param paths - Paths from the repository root
 * @param context - What the plan reads besides the paths
 * @returns One value per output of the `changes / filter` job
 */
export function ciPlan(paths: readonly string[], context: PlanContext = {}): CiPlan {
  return planReport(paths, context).plan;
}

/**
 * The content of every changed manifest, at the merge-base and at the head.
 *
 * @param root - Repository root
 * @param base - Base commit, or the merge-base itself
 * @param paths - Changed paths
 * @returns Content by path. The head is the working tree
 */
export function manifestTexts(
  root: string,
  base: string,
  paths: readonly string[],
): Readonly<Record<string, ManifestText>> {
  const git = (args: readonly string[]): string | undefined => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    return proc.exitCode === 0 ? proc.stdout.toString() : undefined;
  };
  const from = git(["merge-base", base, "HEAD"])?.trim() || base;
  return Object.fromEntries(
    paths.filter(isManifest).map((path) => {
      const file = join(root, path);
      return [
        path,
        {
          before: git(["show", `${from}:${path}`]),
          after: existsSync(file) ? readFileSync(file, "utf8") : undefined,
        },
      ];
    }),
  );
}

/**
 * The newest release of each driver that has a `latest` floor job.
 *
 * @returns Version by package name, without the packages the registry did not answer for
 */
export async function latestDrivers(): Promise<Readonly<Record<string, string>>> {
  const packages = FLOOR_ENTRIES.filter((entry) => entry.version === "latest").map(
    (entry) => FLOOR_DRIVERS[entry.driver]!.pkg,
  );
  const found = await Promise.all(
    packages.map(async (name) => {
      try {
        const response = await fetch(`https://registry.npmjs.org/${name}/latest`, {
          signal: AbortSignal.timeout(10_000),
        });
        const { version } = (await response.json()) as { version?: unknown };
        return response.ok && typeof version === "string" ? [[name, version] as const] : [];
      } catch {
        return [];
      }
    }),
  );
  return Object.fromEntries(found.flat());
}

async function writeOutputs(
  root: string,
  base: string,
  head: string,
  labels: readonly string[],
): Promise<void> {
  const paths = diffPaths(root, base, head);
  const report = planReport(paths, {
    manifests: manifestTexts(root, base, paths),
    latest: await latestDrivers(),
    labels,
  });
  const text = Object.entries(report.plan)
    .map(([key, value]) => `${key}=${String(value)}\n`)
    .join("");
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output.length > 0) appendFileSync(output, text);
  process.stdout.write(text);
  const markdown = formatReport(report);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary.length > 0) appendFileSync(summary, markdown);
  process.stdout.write(`\n${markdown}`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { base: { type: "string" }, head: { type: "string" }, labels: { type: "string" } },
    args: process.argv.slice(2),
    strict: true,
  });
  if (values.base === undefined || values.head === undefined) {
    console.error("usage: bun ./scripts/ci-paths.ts --base <sha> --head <sha> [--labels <json>]");
    process.exit(1);
  }
  try {
    const labels = JSON.parse(values.labels || "[]") as string[];
    await writeOutputs(repoRoot(), values.base, values.head, labels);
  } catch (error: unknown) {
    console.error("[ci-paths]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
