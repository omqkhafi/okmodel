/**
 * Shards for the Postgres suite jobs.
 *
 * A shard runs only test files that need Postgres: files whose import closure
 * reaches a module that reads `REQUIRE_DOCKER` (the gate in
 * `packages/harness/src/docker-gate.ts`, or a file that reads it itself).
 * Every other file runs only in the `test / <group>` jobs, which already run
 * every file. A pull request that starts the suite runs one job per shard,
 * each with its own topology. Local `postgres-suite.ts` without `--shard`
 * still runs every file.
 *
 * Files are dealt by measured time: longest first, each to the shard with the
 * least time so far. The times are `tests/fixtures/ci-timings/postgres.json`
 * (`scripts/ci-shard-timings.ts` refreshes them from CI runs). A file with no
 * time weighs the median of the others and is listed in the job summary.
 * Files that need `dist/` stay on {@link POSTGRES_BUILD_SHARD}, the one shard
 * that downloads or builds it.
 *
 *   bun ./scripts/ci-postgres-shards.ts s3
 *   bun ./scripts/ci-postgres-shards.ts --plan s3
 *
 * The first prints that shard's files, one path per line. The second writes
 * `needs_build=yes|no` to `GITHUB_OUTPUT` and the shard's time and the files
 * with no timing to the step summary.
 *
 * On a pull request the suite runs only the files `scripts/ci-postgres-select.ts` picked, on only
 * as many shards as their measured time needs. `scripts/ci-paths.ts` passes both as
 * `OKM_PG_FILES` and `OKM_PG_SHARDS`, JSON lists. Without them every file is dealt to every shard.
 */

import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import {
  medianWeight,
  missingSummary,
  missingTimings,
  readTimings,
  type Timings,
} from "./ci-shard-timings.js";

/**
 * Shard names, in job order. The workflow matrix lists these same names. A name says nothing
 * about the files on it: the deal changes when the timings do.
 */
export const POSTGRES_SHARDS = ["s1", "s2", "s3", "s4", "s5", "s6"] as const;

/** One Postgres suite job. */
export type PostgresShard = (typeof POSTGRES_SHARDS)[number];

/** Suite time one shard of a partial run is sized for. */
export const SHARD_TARGET_MS = 5 * 60_000;

/**
 * The shard that runs `bun run build`.
 *
 * Its files import the package name or read `dist/`. The other shards load
 * TypeScript source and skip the build.
 */
export const POSTGRES_BUILD_SHARD: PostgresShard = "s1";

/**
 * Files that need the built package and are not under `packages/reference-app/`.
 *
 * The CI groups read this too (`groupNeedsDist`), so it also lists files that
 * do not need Postgres. A reference-app test that needs Postgres always lands
 * on {@link POSTGRES_BUILD_SHARD} by prefix.
 */
const BUILD_FILES: ReadonlySet<string> = new Set([
  "tests/adopt-index-pg.test.ts",
  "tests/baseline-pg.test.ts",
  "tests/client-close.test.ts",
  "tests/early-close.test.ts",
  "tests/import-drizzle-baseline-pg.test.ts",
  "tests/package.test.ts",
  "tests/quickstart.test.ts",
  "tests/recipes.test.ts",
  "tests/pull-adopt-pg.test.ts",
  "tests/pull-casing-fk-pg.test.ts",
  "tests/pull-pg.test.ts",
  "tests/seed-import.test.ts",
]);

/** One shard after the files have been dealt. */
export type PostgresShardGroup = {
  /** Job name after `suite / <version> /`. */
  readonly name: PostgresShard;
  /** Paths from the repository root, `/` separated, sorted. */
  readonly files: readonly string[];
  /** True when this shard must run `bun run build` before the tests. */
  readonly needsBuild: boolean;
  /** Milliseconds the timings say the shard takes, without the job's fixed cost. */
  readonly milliseconds: number;
};

/** The deal of every Postgres file. */
export type PostgresShardPlan = {
  /** One group per shard, in {@link POSTGRES_SHARDS} order. */
  readonly groups: readonly PostgresShardGroup[];
  /** Files with no timing, which weighed {@link PostgresShardPlan.weight}. */
  readonly missing: readonly string[];
  /** Milliseconds a file with no timing weighed. */
  readonly weight: number;
};

/**
 * Whether a file reads `dist/` or imports the package by name.
 *
 * @param file - Path from the repository root
 * @returns True when the file belongs on {@link POSTGRES_BUILD_SHARD}
 */
export function postgresFileNeedsBuild(file: string): boolean {
  return file.startsWith("packages/reference-app/") || BUILD_FILES.has(file);
}

/**
 * Whether `name` is one of {@link POSTGRES_SHARDS}.
 *
 * @param name - Argument from the command line or the workflow matrix
 * @returns True when `name` is a shard
 */
export function isPostgresShard(name: string): name is PostgresShard {
  return (POSTGRES_SHARDS as readonly string[]).includes(name);
}

/**
 * Reads `--shard <name>` from a `postgres-suite` argument list.
 *
 * @param argv - `process.argv`, including the runtime and the script
 * @returns The shard, or undefined when `--shard` is absent
 */
export function parsePostgresShard(argv: readonly string[]): PostgresShard | undefined {
  const index = argv.indexOf("--shard");
  if (index === -1) return undefined;
  const name = argv[index + 1];
  if (name === undefined || !isPostgresShard(name)) {
    throw new Error(
      `usage: bun ./scripts/postgres-suite.ts [--shard ${POSTGRES_SHARDS.join("|")}]`,
    );
  }
  return name;
}

/** A module that decides whether Postgres tests run, skip, or fail. */
const POSTGRES_GATE = /process\.env(?:\.REQUIRE_DOCKER\b|\[["']REQUIRE_DOCKER["']\])/;

/**
 * Module specifiers a file loads at runtime: `import … from`, `export … from`,
 * a bare `import "…"`, and `import("…")` with a string literal. `import type`
 * and `export type` load nothing and are left out.
 */
const SPECIFIER =
  /(?:^|[\s;}])(?:import|export)(?!\s+type\s)(?:[\s\w{},*$]*?\sfrom\s*|\s*\(\s*|\s+)["']([^"']+)["']/g;

/** One file of the import graph. */
export type GraphModule = {
  /** The file's text. */
  readonly source: string;
  /** Whether it reads `REQUIRE_DOCKER`. */
  readonly gate: boolean;
  /** Repository files its import specifiers name. */
  readonly imports: readonly string[];
};

/**
 * Reads one checkout's files as graph nodes, each file once.
 *
 * Relative imports and workspace packages (`@okmodel/*` exports) are followed; other packages are
 * not.
 *
 * @param root - Repository root
 * @returns The node of a repository-root path
 */
export function importGraph(root: string): (file: string) => GraphModule {
  const workspaces = workspaceExports(root);
  const modules = new Map<string, GraphModule>();
  return (file) => {
    const known = modules.get(file);
    if (known !== undefined) return known;
    const source = readFileSync(join(root, file), "utf8");
    const imports: string[] = [];
    for (const match of source.matchAll(SPECIFIER)) {
      const target = resolveSpecifier(root, workspaces, file, match[1] ?? "");
      if (target !== undefined) imports.push(target);
    }
    const module = { source, gate: POSTGRES_GATE.test(source), imports };
    modules.set(file, module);
    return module;
  };
}

/**
 * Test files that need Postgres.
 *
 * A file needs Postgres when its import closure reaches a module that reads
 * `REQUIRE_DOCKER`: the harness gate behind `postgresTest`, or a test that
 * reads it itself. That is the rule the tests use to skip without a
 * database, so a file outside this list runs the same tests with or without
 * one. `src/` never reads the gate.
 *
 * @param root - Repository root
 * @param files - Test files, repository-root paths
 * @returns The files that need Postgres, in input order
 */
export function postgresTestFiles(root: string, files: readonly string[]): readonly string[] {
  const read = importGraph(root);
  return files.filter((file) => {
    const seen = new Set([file]);
    const pending = [file];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const module = read(next);
      if (module.gate) return true;
      for (const target of module.imports) {
        if (seen.has(target)) continue;
        seen.add(target);
        pending.push(target);
      }
    }
    return false;
  });
}

/**
 * `@okmodel/*` package names and their string `exports`, as root paths.
 *
 * @param root - Repository root
 * @returns Package name to subpath (`.`, `./fixtures`) to file
 */
function workspaceExports(root: string): ReadonlyMap<string, Readonly<Record<string, string>>> {
  const packages = new Map<string, Readonly<Record<string, string>>>();
  const dir = join(root, "packages");
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return packages;
  }
  for (const entry of entries) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(join(dir, entry, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (typeof manifest !== "object" || manifest === null) continue;
    const { name, exports } = manifest as { name?: unknown; exports?: unknown };
    if (typeof name !== "string" || typeof exports !== "object" || exports === null) continue;
    const paths: Record<string, string> = {};
    for (const [subpath, target] of Object.entries(exports)) {
      if (typeof target === "string") paths[subpath] = toRootPath(join("packages", entry, target));
    }
    packages.set(name, paths);
  }
  return packages;
}

function resolveSpecifier(
  root: string,
  workspaces: ReadonlyMap<string, Readonly<Record<string, string>>>,
  from: string,
  specifier: string,
): string | undefined {
  if (specifier.startsWith(".")) {
    const base = join(root, dirname(from), specifier);
    const candidates = [
      base,
      base.replace(/\.([cm]?)js$/, ".$1ts"),
      base.replace(/\.jsx$/, ".tsx"),
      `${base}.ts`,
      join(base, "index.ts"),
    ];
    const found = candidates.find((candidate) => isFile(candidate));
    return found === undefined ? undefined : toRootPath(relative(root, found));
  }
  for (const [name, paths] of workspaces) {
    if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
    return paths[`.${specifier.slice(name.length)}`];
  }
  return undefined;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function toRootPath(path: string): string {
  return path.split(sep).join("/");
}

/**
 * Deals every Postgres file to a shard.
 *
 * Files that need `dist/` go to {@link POSTGRES_BUILD_SHARD} first. The rest go longest first, each
 * to the shard with the least time so far; a tie goes to the earlier shard, and files of equal
 * weight go in path order, so the deal is the same on every runner.
 *
 * @param files - Files from {@link postgresTestFiles}, repository-root paths
 * @param timings - Committed durations, from {@link readTimings}
 * @param count - How many of {@link POSTGRES_SHARDS}, from the first, take files
 * @returns The shards, the files with no timing, and the weight those got
 */
export function assignPostgresShards(
  files: readonly string[],
  timings: Timings,
  count: number = POSTGRES_SHARDS.length,
): PostgresShardPlan {
  const weight = medianWeight(files, timings);
  const timeOf = (file: string): number => timings.get(file) ?? weight;
  const names = POSTGRES_SHARDS.slice(0, count);
  const buckets = names.map(() => [] as string[]);
  const loads = names.map(() => 0);
  const place = (file: string, index: number): void => {
    buckets[index]?.push(file);
    loads[index] = (loads[index] ?? 0) + timeOf(file);
  };
  const build = names.indexOf(POSTGRES_BUILD_SHARD);
  const rest: string[] = [];
  for (const file of files) {
    if (postgresFileNeedsBuild(file)) place(file, build);
    else rest.push(file);
  }
  rest.sort(
    (left, right) => timeOf(right) - timeOf(left) || (left < right ? -1 : left > right ? 1 : 0),
  );
  for (const file of rest) {
    let lightest = 0;
    for (let index = 1; index < loads.length; index += 1) {
      if ((loads[index] ?? 0) < (loads[lightest] ?? 0)) lightest = index;
    }
    place(file, lightest);
  }
  return {
    groups: names.map((name, index) => ({
      name,
      files: [...(buckets[index] ?? [])].sort(),
      needsBuild: (buckets[index] ?? []).some(postgresFileNeedsBuild),
      milliseconds: loads[index] ?? 0,
    })),
    missing: missingTimings(files, timings),
    weight,
  };
}

/**
 * How many shards a partial run starts.
 *
 * One per {@link SHARD_TARGET_MS} of measured time, never more than there are shards, and never
 * so many that one would be empty: the files that need `dist/` all go to one shard.
 *
 * @param files - Selected files
 * @param timings - Committed durations
 * @param weight - Milliseconds a file with no timing weighs
 * @returns Zero for no files
 */
export function postgresShardCount(
  files: readonly string[],
  timings: Timings,
  weight: number = medianWeight(files, timings),
): number {
  if (files.length === 0) return 0;
  const total = files.reduce((sum, file) => sum + (timings.get(file) ?? weight), 0);
  const free = files.filter((file) => !postgresFileNeedsBuild(file)).length;
  const fillable = free + (free === files.length ? 0 : 1);
  return Math.max(
    1,
    Math.min(POSTGRES_SHARDS.length, fillable, Math.ceil(total / SHARD_TARGET_MS)),
  );
}

/**
 * The shards of one job: the selection the workflow passed, or every Postgres file.
 *
 * @param root - Repository root
 * @param discovered - Every discovered test file
 * @param env - `OKM_PG_FILES` and `OKM_PG_SHARDS`, or neither
 * @returns The same deal on every runner for the same environment
 * @throws When the variables are not JSON lists
 */
export function postgresShardsFromEnv(
  root: string,
  discovered: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): PostgresShardPlan {
  const files = env.OKM_PG_FILES;
  if (files === undefined || files === "") return postgresShards(root, discovered);
  const shards = JSON.parse(env.OKM_PG_SHARDS ?? "null") as unknown;
  if (!Array.isArray(shards)) throw new Error("OKM_PG_FILES is set without OKM_PG_SHARDS");
  return assignPostgresShards(
    JSON.parse(files) as string[],
    readTimings(root, "postgres"),
    shards.length,
  );
}

/**
 * The shards for one checkout.
 *
 * @param root - Repository root
 * @param discovered - Every discovered test file
 * @returns {@link assignPostgresShards} over the files that need Postgres, by the committed timings
 */
export function postgresShards(root: string, discovered: readonly string[]): PostgresShardPlan {
  return assignPostgresShards(postgresTestFiles(root, discovered), readTimings(root, "postgres"));
}

if (import.meta.main) {
  const plan = process.argv[2] === "--plan";
  const name = plan ? process.argv[3] : process.argv[2];
  if (name === undefined || !isPostgresShard(name)) {
    console.error(
      `usage: bun ./scripts/ci-postgres-shards.ts [--plan] <${POSTGRES_SHARDS.join("|")}>`,
    );
    process.exit(1);
  }
  const { discoverTestFiles, POSTGRES_EXCLUSIONS } = await import("./postgres-suite.js");
  const { repoRoot } = await import("./root.js");
  const root = repoRoot();
  const dealt = postgresShardsFromEnv(root, discoverTestFiles(root));
  const group = dealt.groups.find((item) => item.name === name);
  if (group === undefined || group.files.length === 0) {
    console.error(`postgres shard ${name} has no files`);
    process.exit(1);
  }
  if (!plan) {
    process.stdout.write(`${group.files.join("\n")}\n`);
    process.exit(0);
  }
  const output = process.env.GITHUB_OUTPUT;
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const answer = group.needsBuild ? "yes" : "no";
  const text = `shard ${name}: ${String(group.files.length)} files, ${(group.milliseconds / 1000).toFixed(0)} s by the timings, needs dist: ${answer}\n`;
  process.stdout.write(text);
  if (output !== undefined && output !== "") appendFileSync(output, `needs_build=${answer}\n`);
  // A file the suite excludes is dealt but never run, so it has no time to report.
  const excluded = new Set(POSTGRES_EXCLUSIONS.map((item) => item.file));
  const missing = missingSummary(
    `suite / ${name}`,
    missingTimings(
      group.files.filter((file) => !excluded.has(file)),
      readTimings(root, "postgres"),
    ),
    dealt.weight,
  );
  if (missing !== "") process.stdout.write(missing);
  if (summary !== undefined && summary !== "") appendFileSync(summary, `${text}\n${missing}\n`);
}
