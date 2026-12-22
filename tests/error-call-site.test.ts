/**
 * `error.stack` names the caller's line, on Node and on Bun
 * (decision:an-error-stack-names-the-caller-s-line).
 *
 * The fixture runs one failing read through `await`, `.then`, `Promise.all`, a
 * returned handle, a write, and a `watch` subscription. It runs on both runtimes
 * against one build of the sources, so the package's own frames sit under
 * `/dist/` the way an installed package's do.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "fixtures", "call-site", "run.mjs");
let root = "";
let file = "";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "okm-call-site-"));
  const build = Bun.spawnSync(
    [
      "bun",
      "build",
      "./src/runtime/pg/postgresjs.ts",
      "./src/dialects/pg/index.ts",
      "./src/runtime/warnings/index.ts",
      "./src/runtime/pg/watch.ts",
      "--outdir",
      join(root, "dist"),
      "--root",
      "./src",
      "--format",
      "esm",
      "--target",
      "node",
      "--splitting",
      "--chunk-naming=shared/[hash].js",
      "--external",
      "postgres",
      "--external",
      "@electric-sql/pglite",
      "--external",
      "pg",
      "--external",
      "bun",
      "--external",
      "@neondatabase/serverless",
    ],
    { cwd: join(import.meta.dir, "..") },
  );
  expect(build.exitCode, build.stderr.toString()).toBe(0);
  file = join(root, "run.mjs");
  copyFileSync(FIXTURE, file);
  // The build leaves `postgres` external: resolve it from the repository.
  Bun.spawnSync([
    "ln",
    "-s",
    join(import.meta.dir, "..", "node_modules"),
    join(root, "node_modules"),
  ]);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

type Stacks = Record<string, string[]>;

function run(runtime: "node" | "bun", warn: boolean): Stacks {
  const done = Bun.spawnSync([runtime, file], {
    cwd: root,
    env: { ...process.env, WARNINGS: warn ? "1" : "0" },
  });
  expect(done.exitCode, done.stderr.toString()).toBe(0);
  const line = done.stdout.toString().trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as Stacks;
}

/** The frames under the message. */
const frames = (stack: string[] | undefined): string[] =>
  (stack ?? []).filter((line) => /^\s+at /.test(line));

const SHAPES = ["await", "then", "all", "return", "write", "aggregate", "sync", "stream"] as const;

test("Node: the first frame is the caller's file, with no warnings and no capture at the call", () => {
  const stacks = run("node", false);
  for (const shape of [...SHAPES, "subscription"]) {
    const [first] = frames(stacks[shape]);
    expect(first, `${shape}: ${stacks[shape]?.join("\n")}`).toContain("run.mjs");
    for (const line of frames(stacks[shape])) expect(line).not.toContain("/dist/");
  }
});

test("Node with warnings behaves the same", () => {
  const stacks = run("node", true);
  for (const shape of [...SHAPES, "subscription"]) {
    expect(frames(stacks[shape])[0], `${shape}: ${stacks[shape]?.join("\n")}`).toContain("run.mjs");
  }
});

test("Bun with warnings: the first frame is the caller's file", () => {
  const stacks = run("bun", true);
  for (const shape of [...SHAPES, "subscription"]) {
    const [first] = frames(stacks[shape]);
    expect(first, `${shape}: ${stacks[shape]?.join("\n")}`).toContain("run.mjs");
    for (const line of frames(stacks[shape])) expect(line).not.toContain("/dist/");
  }
});

test("Bun without warnings: a subscription names its caller, a read keeps its stack", () => {
  const stacks = run("bun", false);
  expect(frames(stacks.subscription)[0]).toContain("run.mjs");
  // No caller frame exists to show, so the stack is left as it was.
  for (const shape of SHAPES) expect(stacks[shape]?.[0]).toContain("OkmError");
});

// A handle on Bun without `warnings` must not build an Error. A regression to
// always-capture costs +5% wall and +17% peak heap at 10k handles in flight.
test("Bun without warnings: creating and awaiting a handle makes no Error", () => {
  const done = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "call-site", "count.ts")]);
  expect(done.exitCode, done.stderr.toString()).toBe(0);
  const counts = JSON.parse(done.stdout.toString().trim().split("\n").at(-1) ?? "") as {
    plain: number;
    warned: number;
  };
  // A collection between the two reads can only lower the count.
  expect(counts.plain).toBeLessThanOrEqual(0);
  // Warnings keep the one capture a read already took: 100 reads, `one()`, and the insert.
  expect(counts.warned).toBeGreaterThanOrEqual(100);
  expect(counts.warned).toBeLessThanOrEqual(105);
});

// 10k handles held at once. Base (origin/main) retains 986 bytes a handle on Bun, so 1,035 is +5%.
// Sampled with `process.memoryUsage()`: polling `heapStats()` made a run 30 times slower.
test("Bun without warnings: 10k held handles retain no more than base plus 5%", () => {
  const bench = join(import.meta.dir, "..", "packages", "bench", "src", "call-site.mjs");
  const done = Bun.spawnSync(
    ["bun", bench, join(root, "dist"), "--runs", "1", "--ops", "100", "--held", "10000"],
    { cwd: root },
  );
  expect(done.exitCode, done.stderr.toString()).toBe(0);
  const result = JSON.parse(done.stdout.toString().trim().split("\n").at(-1) ?? "") as {
    bytes: number;
  };
  expect(result.bytes).toBeLessThanOrEqual(1035);
});
