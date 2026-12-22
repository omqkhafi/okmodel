/**
 * Decides which optional jobs a pull request runs inside `gate / check`.
 *
 *   bun ./scripts/ci-paths.ts --base <sha> --head <sha>
 *
 * Writes `postgres=`, `floors=`, `lifecycle=`, `composition=`, `site=`, `examples=`, `pack=`,
 * `docsloop=`, and `docspages=` lines to `GITHUB_OUTPUT` when that file is set, and always prints the same lines.
 * `postgres` is true when the diff touches dialects, adapters, runtime, migrate, or what defines
 * the suite: the pull request then runs Postgres 18. `floors` is true when the diff touches
 * `src/adapters`, `packages/harness/`, `package.json`, `bun.lock`, the floor script, or the
 * suite workflow: the pull request then runs the driver floor jobs. `lifecycle` is true when the diff
 * touches dialects, migrate, or `tests/lifecycle`: the pull request then runs
 * the migration lifecycle property on Postgres 18. `site` is true when the
 * diff touches `src/tooling` or `src/dialects`: the pull request then runs the
 * site tests, because that is where CLI output the hero reads is produced.
 * `examples` is true when the diff touches `examples/`, `src/runtime/`,
 * `src/dialects/`, or Frameworks handbook pages under
 * `site/content/docs/frameworks/`. The pull request then runs the examples
 * job.
 * `pack` is true when the diff touches a path `package.json` `files` packs
 * (`dist`, `docs`, `schemas`, `skills`, `README.md`, `LICENSE`), a root
 * README, LICENSE, LICENCE, CHANGELOG, CHANGES, or HISTORY name npm always
 * packs, or `src/`, `scripts/`, `packages/harness/`, or `package.json`. The pull request then
 * runs the pack contract and the packed-tarball check.
 * `docsloop` is true when the diff touches what can change the output of a handbook program
 * and `postgres` is false. The pull request then runs the docs loop on Postgres 18; a suite run
 * holds the loop itself.
 * `docspages` is the comma-separated pages the loop is limited to, when only handbook pages can
 * change its result. Empty means every page.
 * `bench` is the comma-separated ids of the `packages/bench` suites whose hot path the diff touches
 * (`scripts/perf-suites.ts`, `PERF.md`). Empty when it touches none. The `perf / bench` job runs
 * those suites, base and pull request on one runner, and reports to the job summary. It never
 * fails and is not part of the gate.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { docsLoopInputs } from "./docs-loop-cache.js";
import { suitesFor } from "./perf-suites.js";
import { repoRoot } from "./root.js";

/** Files that say what the suite runs. A change to one is proven by running it. */
const SUITE_DEFINITION: ReadonlySet<string> = new Set([
  ".github/workflows/postgres-suite.yml",
  "scripts/ci-postgres-shards.ts",
  "scripts/postgres-exclusions.ts",
  "scripts/postgres-serial-lane.ts",
  "scripts/postgres-suite.ts",
]);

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

/**
 * Whether a pull request runs the driver floor jobs.
 *
 * A driver can break only through its adapter, the harness that runs its suites, the declared
 * versions, or the job itself. Before release runs the floors whatever changed.
 *
 * @param paths - Paths from the repository root
 * @returns True when the floor jobs must run
 */
export function floorsRelevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      path.startsWith("src/adapters/") ||
      path.startsWith("packages/harness/") ||
      path === "package.json" ||
      path === "bun.lock" ||
      path === "scripts/ci-driver-floor.ts" ||
      path === ".github/workflows/postgres-suite.yml",
  );
}

/**
 * Whether a pull request runs the composition cases on Postgres 18.
 *
 * The cases exercise runtime writes. A dialect or runtime change can move
 * a row, a tenant predicate, or a concealed value.
 *
 * @param paths - Paths in the pull request
 * @returns `true` when the composition job must succeed
 */
export function compositionRelevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      path === "src/dialects" ||
      path.startsWith("src/dialects/") ||
      path === "src/runtime" ||
      path.startsWith("src/runtime/") ||
      path === "tests/composition" ||
      path.startsWith("tests/composition/"),
  );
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
 * Whether a pull request runs the site tests inside `gate / check`.
 *
 * CLI text the site checks is produced under `src/tooling` and `src/dialects`.
 * The Site workflow is not a required check, so a change there has to be
 * requested here or the gate merges a red hero.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is in those trees
 */
export function siteTestsRelevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      path === "src/tooling" ||
      path.startsWith("src/tooling/") ||
      path === "src/dialects" ||
      path.startsWith("src/dialects/"),
  );
}

/**
 * Whether a pull request runs the framework examples job inside `gate / check`.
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
 * Whether a pull request runs the pack contract inside `gate / check`.
 *
 * The packed file list drifts when a path in `package.json` `files` changes,
 * when npm packs a root README, LICENSE, LICENCE, CHANGELOG, CHANGES, or
 * HISTORY name, and when `src/`, `scripts/`, `packages/harness/`, or `package.json` changes.
 * The job also runs `scripts/packed-check.ts`, and the packed `okm driver test` is bundled from
 * the harness. The Before release run still runs the contract. A pull request that does
 * not touch those paths skips it.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path can change the packed list
 */
export function packContractRelevant(paths: readonly string[]): boolean {
  const packed = packedEntries();
  return paths.some(
    (path) =>
      path === "package.json" ||
      path === "src" ||
      path.startsWith("src/") ||
      path === "scripts" ||
      path.startsWith("scripts/") ||
      // The packed `okm driver test` runner bundles the harness suites.
      path.startsWith("packages/harness/") ||
      npmAlwaysPacked(path) ||
      packed.some((entry) => path === entry || path.startsWith(`${entry}/`)),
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
 * come from `docsLoopInputs`, the list the loop's result cache already hashes.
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
      path.startsWith(HANDBOOK_PAGES) ||
      files.includes(path) ||
      directories.some((directory) => path.startsWith(`${directory}/`)),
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
const ALWAYS_PACKED_ROOT = /^(?:readme|license|licence|changelog|changes|history)(?:\.[^/]+)?$/i;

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
  const proc = Bun.spawnSync(["git", "diff", "--name-only", `${base}...${head}`], {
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
  readonly floors: boolean;
  readonly lifecycle: boolean;
  readonly composition: boolean;
  readonly site: boolean;
  readonly examples: boolean;
  readonly pack: boolean;
  readonly docsloop: boolean;
  /** Comma-separated pages for `OKM_DOCS_PAGE`. Empty runs every page. */
  readonly docspages: string;
  /** Comma-separated bench suite ids. Report only, not part of the gate. */
  readonly bench: string;
}

/**
 * The plan for one diff. CI writes it to `GITHUB_OUTPUT` and `pr:check` runs it.
 *
 * @param paths - Paths from the repository root
 * @returns One value per output of the `changes / filter` job
 */
export function ciPlan(paths: readonly string[]): CiPlan {
  return {
    postgres: postgres18Relevant(paths),
    floors: floorsRelevant(paths),
    lifecycle: lifecycleRelevant(paths),
    composition: compositionRelevant(paths),
    site: siteTestsRelevant(paths),
    examples: examplesRelevant(paths),
    pack: packContractRelevant(paths),
    docsloop: docsLoopRelevant(paths),
    docspages: docsLoopPages(repoRoot(), paths)?.join(",") ?? "",
    bench: suitesFor(paths).join(","),
  };
}

function writeOutputs(paths: readonly string[]): void {
  const text = Object.entries(ciPlan(paths))
    .map(([key, value]) => `${key}=${String(value)}\n`)
    .join("");
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output.length > 0) appendFileSync(output, text);
  process.stdout.write(text);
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
    writeOutputs(diffPaths(repoRoot(), values.base, values.head));
  } catch (error: unknown) {
    console.error("[ci-paths]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
