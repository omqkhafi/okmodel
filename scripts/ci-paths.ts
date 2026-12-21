/**
 * Decides which optional jobs a pull request runs inside `gate / check`.
 *
 *   bun ./scripts/ci-paths.ts --base <sha> --head <sha>
 *
 * Writes `postgres=`, `lifecycle=`, `composition=`, `site=`, `examples=`, `pack=`, and
 * `docsloop=` lines to `GITHUB_OUTPUT` when that file is set, and always prints the same lines.
 * `postgres` is true when `scripts/ci-postgres-select.ts` selects at least one file: the pull
 * request then runs those files on Postgres 18. `pg_files` is that list as JSON (empty for the
 * whole suite), `pg_shards` the shard names it needs, and `pg_drivers` whether the driver floor
 * and pooler jobs run too: the diff touches dialects, adapters, runtime, or migrate, runs
 * everything, or selects a pooler file. `lifecycle` is true when the diff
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
 * and the Postgres 18 suite does not already run the loop. The pull request then runs the docs
 * loop on Postgres 18.
 * `bench` is the comma-separated ids of the `packages/bench` suites whose hot path the diff touches
 * (`scripts/perf-suites.ts`, `PERF.md`). Empty when it touches none. The `perf / bench` job runs
 * those suites, base and pull request on one runner, and reports to the job summary. It never
 * fails and is not part of the gate.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { assignPostgresShards, postgresShardCount, POSTGRES_SHARDS } from "./ci-postgres-shards.js";
import {
  selectionSummary,
  selectPostgresFiles,
  type PostgresSelection,
} from "./ci-postgres-select.js";
import { readTimings } from "./ci-shard-timings.js";
import { docsLoopInputs } from "./docs-loop-cache.js";
import { suitesFor } from "./perf-suites.js";
import { repoRoot } from "./root.js";

/**
 * Whether a diff touches the database code: `src/dialects`, `src/adapters`, `src/runtime`, or
 * `src/tooling/migrate`. It starts the driver floor and pooler jobs. Which suite files run is
 * decided by `scripts/ci-postgres-select.ts`.
 *
 * @param paths - Paths from the repository root
 * @returns True when any path is in those trees
 */
export function postgres18Relevant(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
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

/** The Postgres suite's own runner: a change to it can change what any file does. */
const SUITE_RUNNER: ReadonlySet<string> = new Set([
  "scripts/ci-paths.ts",
  "scripts/ci-postgres-select.ts",
  "scripts/ci-postgres-shards.ts",
  "scripts/postgres-suite.ts",
  "scripts/test-state.ts",
]);

/** What the import graph cannot see. A changed path that matches runs every Postgres file. */
const FULL_RUN: readonly { readonly reason: string; readonly matches: RegExp }[] = [
  { reason: "test harness and Postgres setup", matches: /^packages\/harness\// },
  // Shard times move no behaviour.
  {
    reason: "shared test fixtures and helpers",
    matches: /^tests\/(?:helpers\/|fixtures\/(?!ci-timings\/))/,
  },
  {
    reason: "dependencies, runtime version, or compiler settings",
    matches:
      /^(?:(?:packages\/[^/]+\/)?package\.json|bun\.lock|\.bun-version|bunfig\.toml|(?:packages\/[^/]+\/)?tsconfig[^/]*\.json)$/,
  },
  { reason: "CI workflow", matches: /^\.github\/(?:workflows|actions)\// },
];

/**
 * Why a changed path runs the whole Postgres suite.
 *
 * @param path - Path from the repository root
 * @returns The reason, or undefined when the import graph covers the path
 */
export function postgresFullRunReason(path: string): string | undefined {
  if (SUITE_RUNNER.has(path)) return "the suite runner";
  return FULL_RUN.find((rule) => rule.matches.test(path))?.reason;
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

const DOCS_LOOP = "tests/docs-examples-pg.test.ts";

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
 * A diff whose Postgres selection holds the loop does not start this job: a shard runs it.
 *
 * @param paths - Paths from the repository root
 * @param suite - Files the Postgres suite runs
 * @returns True when the loop is not already part of the suite and a path can change its result
 */
export function docsLoopRelevant(paths: readonly string[], suite: readonly string[]): boolean {
  if (suite.includes(DOCS_LOOP)) return false;
  const { directories, files } = docsLoopInputs(repoRoot());
  return paths.some(
    (path) =>
      path.startsWith(HANDBOOK_PAGES) ||
      files.includes(path) ||
      directories.some((directory) => path.startsWith(`${directory}/`)),
  );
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
 * File list from `git diff --name-only --no-renames base...head` (the merge-base range). A rename
 * lists both names.
 *
 * @param root - Repository root
 * @param base - Base commit
 * @param head - Head commit
 * @returns Paths, without blanks
 */
export function diffPaths(root: string, base: string, head: string): readonly string[] {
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

/** The `changes / filter` outputs that start the Postgres suite. */
export type PostgresOutputs = {
  readonly postgres: boolean;
  /** JSON list of the selected files, or empty for the whole suite. */
  readonly files: string;
  /** Shard names for the job matrix. */
  readonly shards: readonly string[];
  /** Whether the driver floor and pooler jobs run. */
  readonly drivers: boolean;
};

/**
 * What the suite job is started with.
 *
 * @param root - Repository root
 * @param paths - Changed paths
 * @param selection - From `selectPostgresFiles`
 * @returns The outputs. A selection of nothing starts no job
 */
export function postgresOutputs(
  root: string,
  paths: readonly string[],
  selection: PostgresSelection,
): PostgresOutputs {
  const { files, full } = selection;
  const timings = readTimings(root, "postgres");
  const shards =
    full === undefined
      ? assignPostgresShards(files, timings, postgresShardCount(files, timings)).groups.map(
          (group) => group.name,
        )
      : [...POSTGRES_SHARDS];
  return {
    postgres: files.length > 0,
    files: full === undefined && files.length > 0 ? JSON.stringify(files) : "",
    shards,
    drivers:
      files.length > 0 &&
      (full !== undefined ||
        postgres18Relevant(paths) ||
        files.some((file) => file.includes("pooler"))),
  };
}

function writeOutputs(root: string, paths: readonly string[]): void {
  const selection = selectPostgresFiles(root, paths);
  const postgres = postgresOutputs(root, paths, selection);
  const text =
    `postgres=${String(postgres.postgres)}\n` +
    `pg_files=${postgres.files}\n` +
    `pg_shards=${JSON.stringify(postgres.shards)}\n` +
    `pg_drivers=${String(postgres.drivers)}\n` +
    `lifecycle=${lifecycleRelevant(paths) ? "true" : "false"}\n` +
    `composition=${compositionRelevant(paths) ? "true" : "false"}\n` +
    `site=${siteTestsRelevant(paths) ? "true" : "false"}\n` +
    `examples=${examplesRelevant(paths) ? "true" : "false"}\n` +
    `pack=${packContractRelevant(paths) ? "true" : "false"}\n` +
    `docsloop=${docsLoopRelevant(paths, selection.files) ? "true" : "false"}\n` +
    `bench=${suitesFor(paths).join(",")}\n`;
  const output = process.env.GITHUB_OUTPUT;
  if (output !== undefined && output.length > 0) appendFileSync(output, text);
  process.stdout.write(text);
  const line = selectionSummary(selection);
  process.stdout.write(`${line}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== "") appendFileSync(summary, `${line}\n`);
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
    const root = repoRoot();
    writeOutputs(root, diffPaths(root, values.base, values.head));
  } catch (error: unknown) {
    console.error("[ci-paths]", error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
