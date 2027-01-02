/**
 * Postgres suite shards run every file that needs Postgres once, and the CI
 * groups run every file.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  POSTGRES_BUILD_SHARD,
  POSTGRES_SHARDS,
  SHARD_WORKERS,
  assignPostgresShards,
  isPostgresShard,
  parsePostgresShard,
  postgresFileNeedsBuild,
  postgresShards,
  postgresSuiteFiles,
  postgresTestFiles,
} from "./ci-postgres-shards.js";
import { readTimings } from "./ci-shard-timings.js";
import { layoutProblems, type Layout } from "./ci-shard-proof.js";
import { ciTestGroups } from "./ci-test-groups.js";
import { discoverTestFiles } from "./postgres-suite.js";
import { repoRoot } from "./root.js";

const layoutOf = (plan: ReturnType<typeof assignPostgresShards>): Layout =>
  new Map(plan.groups.map((group) => [group.name, group.files]));

/** A fixed pseudo-random key for a name, to put the files in another order. */
function scramble(name: string): number {
  let key = 7;
  for (const char of name) key = Math.imul(key ^ char.charCodeAt(0), 2654435761) >>> 0;
  return key;
}

/** A synthetic set: sixty files of many sizes, two of which need `dist/`. */
function synthetic(): { files: string[]; timings: Map<string, number> } {
  const files: string[] = [];
  const timings = new Map<string, number>();
  for (let index = 0; index < 60; index += 1) {
    const file = `tests/f${String(index).padStart(2, "0")}-pg.test.ts`;
    files.push(file);
    timings.set(file, ((index * 7919) % 97) * 100 + 50);
  }
  files.push("tests/quickstart.test.ts", "packages/reference-app/test/a.test.ts");
  timings.set("tests/quickstart.test.ts", 15_000);
  return { files, timings };
}

test("every Postgres file is on exactly one shard, and every file is in a group or a shard", () => {
  const root = repoRoot();
  const files = discoverTestFiles(root);
  const plan = postgresShards(root, files);
  // An excluded file has its own job and is on no shard.
  expect(layoutProblems(postgresSuiteFiles(root, files), layoutOf(plan))).toEqual([]);
  expect(plan.groups.map((group) => group.name)).toEqual([...POSTGRES_SHARDS]);
  const onShard = new Set(plan.groups.flatMap((group) => group.files));
  const grouped = new Set(ciTestGroups(root).flatMap((group) => group.files));
  for (const file of files) {
    expect(grouped.has(file) || onShard.has(file), file).toBe(true);
  }
});

test("the Postgres 18 suite has at most six shards, and the workflow matrix lists them all", () => {
  expect(POSTGRES_SHARDS.length).toBeLessThanOrEqual(6);
  const workflow = readFileSync(join(repoRoot(), ".github/workflows/postgres-suite.yml"), "utf8");
  const matrix = /\n {8}shard:\n((?: {10}- \S+\n)+)/.exec(workflow)?.[1] ?? "";
  const listed = [...matrix.matchAll(/- (\S+)\n/g)].map((match) => match[1]);
  expect(listed).toEqual([...POSTGRES_SHARDS]);
});

test("the deal is the same for the same files and times, in any input order", () => {
  const { files, timings } = synthetic();
  const first = assignPostgresShards(files, timings);
  expect(assignPostgresShards(files, timings)).toEqual(first);
  expect(assignPostgresShards([...files].reverse(), timings)).toEqual(first);
  const scrambled = [...files].sort((left, right) => scramble(left) - scramble(right));
  expect(scrambled).not.toEqual(files);
  expect(assignPostgresShards(scrambled, timings)).toEqual(first);
});

test("whatever the times, each file is dealt once and none is lost", () => {
  const { files } = synthetic();
  let seed = 12345;
  const random = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 2 ** 32;
  };
  for (let round = 0; round < 25; round += 1) {
    const subset = files.filter(() => random() < 0.8);
    const timings = new Map(
      subset.filter(() => random() < 0.7).map((file) => [file, Math.floor(random() * 60_000)]),
    );
    const plan = assignPostgresShards(subset, timings);
    expect(
      layoutProblems(subset, new Map([...layoutOf(plan)].filter(([, list]) => list.length > 0))),
    ).toEqual([]);
    expect(plan.missing).toEqual(subset.filter((file) => !timings.has(file)));
  }
});

test("the deal is balanced: no shard runs longer than the mean plus its heaviest file", () => {
  const { files, timings } = synthetic();
  const plan = assignPostgresShards(files, timings);
  // None of the synthetic names is in the serial lane but the reference-app one, which has no time.
  const costs = [...timings.values()].map((ms) => ms / SHARD_WORKERS);
  const total = costs.reduce((sum, ms) => sum + ms, 0);
  const heaviest = Math.max(...costs);
  const mean = total / POSTGRES_SHARDS.length;
  for (const group of plan.groups) expect(group.milliseconds).toBeLessThanOrEqual(mean + heaviest);
  const real = repoRoot();
  const dealt = postgresShards(real, discoverTestFiles(real));
  const loads = dealt.groups.map((group) => group.milliseconds);
  const known = readTimings(real, "postgres");
  const longest = Math.max(...known.values());
  expect(Math.max(...loads)).toBeLessThanOrEqual(Math.max(longest, (Math.min(...loads) * 5) / 4));
});

test("a serial lane file counts in full and a parallel one by its share of the workers", () => {
  const lane = "tests/replication.test.ts";
  const files = [lane, "tests/a-pg.test.ts"];
  const plan = assignPostgresShards(files, new Map(files.map((file) => [file, 10_000])));
  const load = (file: string): number | undefined =>
    plan.groups.find((group) => group.files.includes(file))?.milliseconds;
  expect(load(lane)).toBe(10_000);
  expect(load("tests/a-pg.test.ts")).toBe(10_000 / SHARD_WORKERS);
});

test("a file with no timing weighs the median, is listed, and does not fail the deal", () => {
  const timings = new Map([
    ["tests/a-pg.test.ts", 10_000],
    ["tests/b-pg.test.ts", 30_000],
    ["tests/c-pg.test.ts", 20_000],
  ]);
  const files = [...timings.keys(), "tests/new-pg.test.ts"];
  const plan = assignPostgresShards(files, timings);
  expect(plan.missing).toEqual(["tests/new-pg.test.ts"]);
  expect(plan.weight).toBe(20_000);
  const holder = plan.groups.find((group) => group.files.includes("tests/new-pg.test.ts"));
  // A file of the parallel batch adds its time divided by the workers.
  expect(holder?.milliseconds).toBe(20_000 / SHARD_WORKERS);
  expect(assignPostgresShards(files, new Map()).missing).toEqual(files);
});

test("dist files share the build shard and no other shard holds one", () => {
  const { files, timings } = synthetic();
  const plan = assignPostgresShards(files, timings);
  const build = plan.groups.find((group) => group.name === POSTGRES_BUILD_SHARD);
  expect(build?.needsBuild).toBe(true);
  for (const group of plan.groups) {
    if (group.name === POSTGRES_BUILD_SHARD) continue;
    expect(group.needsBuild).toBe(false);
    expect(group.files.some((file) => postgresFileNeedsBuild(file))).toBe(false);
  }
  expect(build?.files).toContain("tests/quickstart.test.ts");
  expect(build?.files).toContain("packages/reference-app/test/a.test.ts");
  const real = repoRoot();
  const dealt = postgresShards(real, discoverTestFiles(real));
  for (const file of postgresTestFiles(real, discoverTestFiles(real))) {
    if (postgresFileNeedsBuild(file)) {
      expect(dealt.groups.find((group) => group.files.includes(file))?.name, file).toBe(
        POSTGRES_BUILD_SHARD,
      );
    }
  }
});

/** A link of the repository itself, under the name `okmodel`. */
const REPOSITORY_LINK = /symlinkSync\(\s*(?:root|repoRoot\(\))\s*,/;
const PACKAGE_NAME = /["'](?:node_modules\/)?okmodel["']/;

/** Postgres files that link the repository and pass without `dist/`, each with why. */
const LINK_WITHOUT_DIST: Readonly<Record<string, string>> = {
  "tests/pull-calls-pg.test.ts": "rewrites the pulled imports to source before it loads them",
  "tests/pull-casing-pg.test.ts": "reads the pulled schema as text and never loads it",
  "tests/pull-identity-pg.test.ts": "rewrites the pulled imports to source before it loads them",
  "tests/pull-out-identity-pg.test.ts":
    "rewrites the pulled imports to source before it loads them",
  "tests/pull-record-scratch-pg.test.ts":
    "rewrites the pulled imports to source, and the pull passes when a pulled schema does not load",
  "tests/pull-reserved-pg.test.ts": "rewrites the pulled imports to source before it loads them",
  "tests/push-data-loss-pg.test.ts": "rewrites the pulled imports to source before it loads them",
};

/** Whether a test file, or a helper it imports from its own folder, links the repository. */
function linksRepository(root: string, file: string): boolean {
  const source = readFileSync(join(root, file), "utf8");
  const helpers = [...source.matchAll(/from "(\.\/[^"]+)\.js"/g)]
    .map((match) => join(dirname(file), `${match[1] ?? ""}.ts`))
    // A test that writes a program holds import lines that name no file here.
    .filter((path) => existsSync(join(root, path)));
  return [source, ...helpers.map((path) => readFileSync(join(root, path), "utf8"))].some(
    (text) => REPOSITORY_LINK.test(text) && PACKAGE_NAME.test(text),
  );
}

test("a Postgres file that links the repository as okmodel is on the build shard or says why not", () => {
  const root = repoRoot();
  const linking = postgresTestFiles(root, discoverTestFiles(root)).filter((file) =>
    linksRepository(root, file),
  );
  expect(linking).toContain("tests/push-index-method-pg.test.ts");
  expect(
    linking.filter((file) => !postgresFileNeedsBuild(file) && !(file in LINK_WITHOUT_DIST)),
    "add each file to BUILD_FILES, or to LINK_WITHOUT_DIST with the reason",
  ).toEqual([]);
  // An entry that no longer links, or that needs the build after all, is stale.
  expect(
    Object.keys(LINK_WITHOUT_DIST).filter(
      (file) => !linking.includes(file) || postgresFileNeedsBuild(file),
    ),
  ).toEqual([]);
});

test("a file needs Postgres when its import closure reads REQUIRE_DOCKER", () => {
  const root = mkdtempSync(join(tmpdir(), "okm-shards-"));
  const write = (path: string, body: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  try {
    write(
      "packages/harness/package.json",
      JSON.stringify({ name: "@okmodel/harness", exports: { "./gate": "./src/gate.ts" } }),
    );
    write("packages/harness/src/gate.ts", 'export const on = process.env.REQUIRE_DOCKER === "1";');
    write("packages/harness/src/helper.ts", 'export * from "./gate.js";');
    write("packages/harness/src/pglite.ts", "export const pglite = 1;");
    write("tests/direct.test.ts", 'import { on } from "../packages/harness/src/gate.js";');
    write("tests/through.test.ts", 'import { on } from "./util/load.js";');
    write(
      "tests/util/load.ts",
      'export const load = () => import("../../packages/harness/src/helper.js");',
    );
    write("tests/workspace.test.ts", 'import { on } from "@okmodel/harness/gate";');
    write("tests/reads.test.ts", 'if (process.env.REQUIRE_DOCKER !== "1") {}');
    write("tests/pglite.test.ts", 'import { pglite } from "../packages/harness/src/pglite.js";');
    write("tests/typed.test.ts", 'import type { on } from "../packages/harness/src/gate.js";');
    write("tests/cycle-a.test.ts", 'import "./cycle-b.js";');
    write("tests/cycle-b.ts", 'import "./cycle-a.test.js";');
    const files = [
      "tests/cycle-a.test.ts",
      "tests/direct.test.ts",
      "tests/pglite.test.ts",
      "tests/reads.test.ts",
      "tests/through.test.ts",
      "tests/typed.test.ts",
      "tests/workspace.test.ts",
    ];
    expect(postgresTestFiles(root, files)).toEqual([
      "tests/direct.test.ts",
      "tests/reads.test.ts",
      "tests/through.test.ts",
      "tests/workspace.test.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parsePostgresShard accepts a shard and refuses anything else", () => {
  expect(parsePostgresShard(["bun", "postgres-suite.ts"])).toBeUndefined();
  expect(parsePostgresShard(["bun", "postgres-suite.ts", "--shard", "s3"])).toBe("s3");
  expect(isPostgresShard("s6")).toBe(true);
  expect(isPostgresShard("tx")).toBe(false);
  expect(isPostgresShard("15")).toBe(false);
  expect(() => parsePostgresShard(["bun", "postgres-suite.ts", "--shard"])).toThrow(/usage/);
  expect(() => parsePostgresShard(["bun", "postgres-suite.ts", "--shard", "nope"])).toThrow(
    /usage/,
  );
});
