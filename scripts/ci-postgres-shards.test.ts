/**
 * Postgres suite shards run every file that needs Postgres once, and the CI
 * groups run every file.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  POSTGRES_BUILD_SHARD,
  POSTGRES_SHARDS,
  assignPostgresShards,
  isPostgresShard,
  parsePostgresShard,
  postgresFileNeedsBuild,
  postgresShardCount,
  postgresShards,
  postgresShardsFromEnv,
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
  const postgres = postgresTestFiles(root, files);
  const plan = postgresShards(root, files);
  expect(layoutProblems(postgres, layoutOf(plan))).toEqual([]);
  expect(plan.groups.map((group) => group.name)).toEqual([...POSTGRES_SHARDS]);
  const onShard = new Set(plan.groups.flatMap((group) => group.files));
  const grouped = new Set(ciTestGroups(root).flatMap((group) => group.files));
  for (const file of files) {
    expect(grouped.has(file) || onShard.has(file), file).toBe(true);
  }
});

test("the Postgres 18 suite has at most six shards, and the workflow starts them all by default", () => {
  expect(POSTGRES_SHARDS.length).toBeLessThanOrEqual(6);
  const workflow = readFileSync(join(repoRoot(), ".github/workflows/postgres-suite.yml"), "utf8");
  const listed = /\n {6}shards:\n(?: {8}.*\n)*? {8}default: '([^']+)'/.exec(workflow)?.[1] ?? "[]";
  expect(JSON.parse(listed)).toEqual([...POSTGRES_SHARDS]);
  expect(workflow).toContain("shard: ${{ fromJSON(inputs.shards) }}");
});

test("a partial run starts one shard per five minutes, at most six, and none for no files", () => {
  const files = Array.from({ length: 20 }, (_, index) => `tests/f${String(index)}-pg.test.ts`);
  const timings = new Map(files.map((file) => [file, 60_000]));
  expect(postgresShardCount([], timings)).toBe(0);
  expect(postgresShardCount(files.slice(0, 1), timings)).toBe(1);
  expect(postgresShardCount(files.slice(0, 5), timings)).toBe(1);
  expect(postgresShardCount(files.slice(0, 6), timings)).toBe(2);
  expect(postgresShardCount(files.slice(0, 20), timings)).toBe(4);
  expect(postgresShardCount(files, new Map(files.map((file) => [file, 600_000])))).toBe(6);
  // Files that need dist/ fill one shard between them, so no shard is left empty.
  const build = ["tests/quickstart.test.ts", "tests/package.test.ts"];
  expect(postgresShardCount(build, new Map(build.map((file) => [file, 600_000])))).toBe(1);
  const mixed = [...build, "tests/f0-pg.test.ts"];
  const heavy = new Map(mixed.map((file) => [file, 600_000]));
  expect(postgresShardCount(mixed, heavy)).toBe(2);
});

test("the files that need dist land on s1, which alone builds, whatever the shard count", () => {
  const { files, timings } = synthetic();
  for (let count = 1; count <= POSTGRES_SHARDS.length; count += 1) {
    const plan = assignPostgresShards(files, timings, count);
    expect(plan.groups.map((group) => group.name)).toEqual(POSTGRES_SHARDS.slice(0, count));
    expect(layoutProblems(files, layoutOf(plan))).toEqual([]);
    expect(plan.groups.filter((group) => group.needsBuild).map((group) => group.name)).toEqual([
      POSTGRES_BUILD_SHARD,
    ]);
    expect(plan.groups[0]?.files).toContain("tests/quickstart.test.ts");
  }
  const without = assignPostgresShards(["tests/f00-pg.test.ts"], timings, 1);
  expect(without.groups[0]?.needsBuild).toBe(false);
});

test("a shard job deals the selection the workflow passed, or every file", () => {
  const root = repoRoot();
  const discovered = discoverTestFiles(root);
  expect(postgresShardsFromEnv(root, discovered, { OKM_PG_FILES: "" })).toEqual(
    postgresShards(root, discovered),
  );
  const files = ["tests/named-collision-pg.test.ts"];
  const plan = postgresShardsFromEnv(root, discovered, {
    OKM_PG_FILES: JSON.stringify(files),
    OKM_PG_SHARDS: '["s1"]',
  });
  expect(plan.groups.map((group) => [group.name, group.files])).toEqual([["s1", files]]);
  expect(() => postgresShardsFromEnv(root, discovered, { OKM_PG_FILES: "[]" })).toThrow(
    /OKM_PG_SHARDS/,
  );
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
  const total = [...timings.values()].reduce((sum, ms) => sum + ms, 0);
  const heaviest = Math.max(...timings.values());
  const mean = total / POSTGRES_SHARDS.length;
  for (const group of plan.groups) expect(group.milliseconds).toBeLessThanOrEqual(mean + heaviest);
  const real = repoRoot();
  const dealt = postgresShards(real, discoverTestFiles(real));
  const loads = dealt.groups.map((group) => group.milliseconds);
  const known = readTimings(real, "postgres");
  const longest = Math.max(...known.values());
  expect(Math.max(...loads)).toBeLessThanOrEqual(Math.max(longest, (Math.min(...loads) * 5) / 4));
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
  expect(holder?.milliseconds).toBe(20_000);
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
