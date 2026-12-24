/**
 * Decides which optional jobs a pull request runs inside `gate / check`. A job starts only for
 * what can change its result.
 *
 *   bun ./scripts/ci-paths.ts --base <sha> --head <sha>
 *
 * Writes one line per {@link CiPlan} key to `GITHUB_OUTPUT` when that file is set, prints the same
 * lines, and writes one line per skipped job, with the reason, to the job summary.
 *
 * Every changed path is on one of two lists. {@link STARTS_NOTHING} starts no job. A path under
 * {@link RULED} starts what the functions below say. A path on neither list, one of
 * {@link EVERYTHING}, or a manifest change this cannot place starts every job. `package.json` and
 * `bun.lock` are read by content (`scripts/ci-manifest.ts`).
 *
 * - `postgres`: the Postgres 18 suite. Dialects, adapters, runtime, migrate, what defines the
 *   suite, or another locked driver version.
 * - `floors`: a JSON list of `{driver, version}`. See {@link floorPlan}.
 * - `lifecycle`: the migration lifecycle property. Dialects, migrate, `tests/lifecycle`.
 * - `site`: the site tests. `site/`, what they read outside it (`scripts/site-reads.ts`), and
 *   `exports`, `version`, `description`, or `license` in `package.json`.
 * - `docscode`: `docs code`. The built package, the handbook pages, the check, or `exports`.
 * - `examples`: the framework examples. `examples/`, `src/runtime`, `src/dialects`, Frameworks pages.
 * - `pooler`: the pooler job without the suite, for a changed file only that job can run.
 * - `pack`: the packed-tarball check.
 * - `docsloop`: the docs loop, when the suite does not run it. `docspages` limits its pages.
 * - `pgfiles`: the changed Postgres test files, when the suite does not run them.
 * - `bench`: the `packages/bench` suites whose hot path the diff touches. Report only.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { FLOOR_DRIVERS, FLOOR_ENTRIES, type FloorEntry } from "./ci-driver-floor.js";
import { isManifest, lockedVersion, manifestEffect, type ManifestText } from "./ci-manifest.js";
import { postgresSuiteFiles } from "./ci-postgres-shards.js";
import { docsLoopInputs, importClosure } from "./docs-loop-cache.js";
import { suitesFor } from "./perf-suites.js";
import { discoverTestFiles } from "./postgres-suite.js";
import { repoRoot } from "./root.js";
import { SITE_READS } from "./site-reads.js";

/** Files that say what the suite runs. A change to one is proven by running it. */
const SUITE_DEFINITION: ReadonlySet<string> = new Set([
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

/**
 * Whether a pull request runs the Postgres 18 suite.
 *
 * The paths are `src/dialects`, `src/adapters`, `src/runtime`, `src/tooling/migrate`, and the
 * files that define the suite.
 * The suite is selected by path. A label does not start it.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is in those trees or files
 */
export function postgres18Relevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      SUITE_DEFINITION.has(path) ||
      path === "src/dialects" ||
      path.startsWith("src/dialects/") ||
      path === "src/adapters" ||
      path.startsWith("src/adapters/") ||
      path === "src/runtime" ||
      path.startsWith("src/runtime/") ||
      path === "src/tooling/migrate" ||
      path.startsWith("src/tooling/migrate/"),
  );
}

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
 * Whether a pull request runs the migration lifecycle property on Postgres 18.
 *
 * The paths are `src/dialects`, `src/tooling/migrate`, and `tests/lifecycle`.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is in those trees
 */
export function lifecycleRelevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      path === "src/dialects" ||
      path.startsWith("src/dialects/") ||
      path === "src/tooling/migrate" ||
      path.startsWith("src/tooling/migrate/") ||
      path === "tests/lifecycle" ||
      path.startsWith("tests/lifecycle/"),
  );
}

/**
 * Whether a diff can change the text `okm` prints: it is produced under `src/tooling` and
 * `src/dialects`.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is in those trees
 */
export function cliTextRelevant(paths: readonly string[]): boolean {
  return paths.some((path) => path.startsWith("src/tooling/") || path.startsWith("src/dialects/"));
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

/**
 * Whether a pull request runs the framework examples inside `gate / check`.
 *
 * The paths are `examples/`, `src/runtime/`, `src/dialects/`, and the
 * Frameworks handbook pages.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is in those trees
 */
export function examplesRelevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      path === "examples" ||
      path.startsWith("examples/") ||
      path === "src/runtime" ||
      path.startsWith("src/runtime/") ||
      path === "src/dialects" ||
      path.startsWith("src/dialects/") ||
      path === "site/content/docs/frameworks" ||
      path.startsWith("site/content/docs/frameworks/") ||
      path === "scripts/examples-test.ts",
  );
}

/**
 * Whether a pull request installs the packed tarball inside `gate / check`.
 *
 * The packed file list drifts when a path in `package.json` `files` changes,
 * when npm packs a root README, LICENSE, or LICENCE name, and when `src/`, `scripts/`, or
 * `packages/harness/` changes. `docs/.npmignore` keeps `docs/decisions/` out. `package.json` is
 * read by content (`ciPlan`).
 * The job runs `scripts/packed-check.ts`, and the packed `okm driver test` is bundled from
 * the harness. A pull request that does not touch those paths skips it.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path can change the packed list
 */
export function packContractRelevant(paths: readonly string[]): boolean {
  const packed = packedEntries();
  return paths.some(
    (path) =>
      path === "src" ||
      path.startsWith("src/") ||
      path === "scripts" ||
      path.startsWith("scripts/") ||
      // The packed `okm driver test` runner bundles the harness suites.
      (path.startsWith("packages/harness/") && !isManifest(path)) ||
      npmAlwaysPacked(path) ||
      (!path.startsWith("docs/decisions/") &&
        packed.some((entry) => path === entry || path.startsWith(`${entry}/`))),
  );
}

/** Handbook pages the docs loop runs. */
const HANDBOOK_PAGES = "site/content/docs/";

/**
 * Whether a pull request runs the docs loop on Postgres 18 inside `gate / check`.
 *
 * The loop (`tests/docs-examples-pg.test.ts`) runs every complete program on a handbook page and
 * compares what it prints with the output fences beside it. A diff can change that comparison
 * through a handbook page, through the loop and what it imports, through the CLI it spawns and the
 * packages the programs import (all of `src/`), and through `packages/harness/`. The code paths
 * come from `docsLoopInputs`, the list the loop's result cache already hashes. `package.json` and
 * `bun.lock` are on that list and are not read here: their content decides (`ciPlan`).
 *
 * A diff that starts the Postgres 18 suite does not start this job: the suite holds the loop.
 *
 * @param paths - Paths from the repository root
 * @returns True when the loop is not already part of the suite and a path can change its result
 */
export function docsLoopRelevant(paths: readonly string[]): boolean {
  if (postgres18Relevant(paths)) return false;
  const { directories, files } = docsLoopInputs(repoRoot());
  return paths.some(
    (path) =>
      !isManifest(path) &&
      (path.startsWith(HANDBOOK_PAGES) ||
        files.includes(path) ||
        directories.some((directory) => path.startsWith(`${directory}/`))),
  );
}

/**
 * The pages the docs loop can be limited to.
 *
 * @param root - Repository root
 * @param paths - Changed paths
 * @returns Page paths for `OKM_DOCS_PAGE`, or undefined when the whole loop has to run: the
 *   loop, its harness, the fences code, or anything else the programs import changed
 */
export function docsLoopPages(
  root: string,
  paths: readonly string[],
): readonly string[] | undefined {
  const { directories, files } = docsLoopInputs(root);
  const code = paths.some(
    (path) =>
      !path.startsWith(HANDBOOK_PAGES) &&
      (files.includes(path) || directories.some((directory) => path.startsWith(`${directory}/`))),
  );
  if (code) return undefined;
  const pages = changedHandbookPages(paths);
  return pages.length === 0 ? undefined : pages;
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

/** Root names npm packs even when `files` does not list them. */
const ALWAYS_PACKED_ROOT = /^(?:readme|license|licence)(?:\.[^/]+)?$/i;

function npmAlwaysPacked(path: string): boolean {
  return !path.includes("/") && ALWAYS_PACKED_ROOT.test(path);
}

/** Directories and files named in the root `package.json` `files` list. */
function packedEntries(): readonly string[] {
  const manifest = JSON.parse(readFileSync(join(repoRoot(), "package.json"), "utf8")) as {
    files?: unknown;
  };
  if (!Array.isArray(manifest.files)) return [];
  return manifest.files.filter((entry): entry is string => typeof entry === "string");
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

/** Which optional jobs a diff starts. The keys are the outputs of the `changes / filter` job. */
export interface CiPlan {
  readonly postgres: boolean;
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
  /** Comma-separated Postgres test files to run without the suite. Empty runs none. */
  readonly pgfiles: string;
  /** Comma-separated bench suite ids. Report only, not part of the gate. */
  readonly bench: string;
}

/** What a plan reads besides the path list. */
export interface PlanContext {
  /** Content of each changed manifest. One that is missing starts every job. */
  readonly manifests?: Readonly<Record<string, ManifestText>>;
  /** The newest release of each driver package, as far as the registry answered. */
  readonly latest?: Readonly<Record<string, string>>;
  readonly root?: string;
}

/** A plan, and one line per job it skips. */
export interface PlanReport {
  readonly plan: CiPlan;
  readonly skipped: readonly string[];
}

/**
 * The plan for one diff, with the reason for each skipped job.
 *
 * @param paths - Paths from the repository root
 * @param context - What the plan reads besides the paths
 * @returns The plan and the skip lines
 */
export function planReport(paths: readonly string[], context: PlanContext = {}): PlanReport {
  const root = context.root ?? repoRoot();
  const live = paths.filter((path) => !listed(STARTS_NOTHING, path));
  const manifest = manifestEffect(live.filter(isManifest), context.manifests ?? {});
  const files = live.filter((path) => !isManifest(path));
  const everything =
    manifest.everything || files.some((path) => listed(EVERYTHING, path) || !listed(RULED, path));

  const postgres = everything || manifest.locked.size > 0 || postgres18Relevant(files);
  const lifecycle = everything || lifecycleRelevant(files);
  const site = everything || manifest.exports || manifest.identity || siteTestsRelevant(files);
  const docscode = everything || manifest.exports || docsCodeRelevant(files);
  const examples = everything || examplesRelevant(files);
  const pooler = !postgres && files.some((path) => POOLER_FILES.includes(path));
  const pack = everything || manifest.pack || packContractRelevant(files);
  const docsloop = !postgres && docsLoopRelevant(files);
  const drivers = everything
    ? new Set(Object.keys(FLOOR_DRIVERS))
    : new Set([...floorDrivers(root, files), ...manifest.drivers]);
  const floors = floorPlan({
    drivers,
    suite: postgres,
    // The head's lockfile: the diff's when it changes it.
    lock: context.manifests?.["bun.lock"]?.after ?? readFileSync(join(root, "bun.lock"), "utf8"),
    latest: context.latest ?? {},
  });
  const changed = new Set(files);
  const pgfiles = postgres
    ? []
    : postgresSuiteFiles(
        root,
        discoverTestFiles(root).filter((file) => changed.has(file)),
      ).filter(
        (file) =>
          !(pooler && POOLER_FILES.includes(file)) &&
          !(lifecycle && LIFECYCLE_FILES.includes(file)),
      );
  const plan: CiPlan = {
    postgres,
    floors: JSON.stringify(floors.run),
    lifecycle,
    site,
    docscode,
    examples,
    pooler,
    pack,
    docsloop,
    docspages: docsloop ? (docsLoopPages(root, files)?.join(",") ?? "") : "",
    pgfiles: pgfiles.join(","),
    bench: suitesFor(paths).join(","),
  };

  const skipped: string[] = [];
  const skip = (ran: boolean, job: string, reason: string): void => {
    if (!ran) skipped.push(`${job}: ${reason}`);
  };
  skip(postgres, "suite / 18", "no dialect, adapter, runtime, migrate, or suite definition path");
  if (drivers.size === 0) skip(false, "floor / *", "no adapter or harness file of a driver");
  else {
    for (const item of floors.skipped) {
      skip(false, `floor / ${item.driver} ${item.version}`, item.reason);
    }
  }
  skip(
    pgfiles.length > 0,
    "changed postgres / 18",
    postgres ? "the suite runs the changed files" : "no changed Postgres test file for this job",
  );
  skip(lifecycle, "lifecycle / 18", "no dialect, migrate, or tests/lifecycle path");
  skip(site, "site / tests", "nothing the site tests read changed");
  skip(docscode, "docs code", "no src/, handbook page, docs code check, or exports change");
  skip(examples, "framework examples", "no example, runtime, dialect, or Frameworks page path");
  skip(postgres || pooler, "pooler / 18", "no suite and no changed pooler test file");
  skip(pack, "package / tarball", "nothing the tarball is built from changed");
  skip(
    docsloop,
    "docs loop / 18",
    postgres ? "the suite runs the loop" : "nothing that changes a handbook program's output",
  );
  skip(plan.bench !== "", "perf / bench", "no hot path of PERF.md");
  skip(
    live.some((path) => DOGFOOD_PATHS.some((glob) => path.startsWith(glob.slice(0, -2)))),
    "dogfood / migrate plan",
    "no tooling, dialect, contracts, or migrate action path",
  );
  return { plan, skipped };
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

async function writeOutputs(root: string, base: string, head: string): Promise<void> {
  const paths = diffPaths(root, base, head);
  const { plan, skipped } = planReport(paths, {
    manifests: manifestTexts(root, base, paths),
    latest: await latestDrivers(),
  });
  const text = Object.entries(plan)
    .map(([key, value]) => `${key}=${String(value)}\n`)
    .join("");
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output.length > 0) appendFileSync(output, text);
  process.stdout.write(text);
  const report = `### Skipped jobs\n\n${skipped.map((line) => `- ${line}\n`).join("")}`;
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary.length > 0) appendFileSync(summary, `${report}\n`);
  process.stdout.write(`\n${report}`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { base: { type: "string" }, head: { type: "string" } },
    args: process.argv.slice(2),
    strict: true,
  });
  if (values.base === undefined || values.head === undefined) {
    console.error("usage: bun ./scripts/ci-paths.ts --base <sha> --head <sha>");
    process.exit(1);
  }
  try {
    await writeOutputs(repoRoot(), values.base, values.head);
  } catch (error: unknown) {
    console.error("[ci-paths]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
