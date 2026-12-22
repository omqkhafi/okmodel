/**
 * The proof that a shard layout runs every file once.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { layoutAtRef, layoutDifference, layoutProblems, laneProblems } from "./ci-shard-proof.js";
import { POSTGRES_SERIAL_LANE } from "./postgres-serial-lane.js";

test("a layout with each file once is exact", () => {
  const layout = new Map([
    ["s1", ["a", "b"]],
    ["s2", ["c"]],
  ]);
  expect(layoutProblems(["a", "b", "c"], layout)).toEqual([]);
});

test("a missing, doubled, extra, or empty shard is a problem", () => {
  const layout = new Map([
    ["s1", ["a", "b"]],
    ["s2", ["b", "z"]],
    ["s3", []],
  ]);
  expect(layoutProblems(["a", "b", "c"], layout)).toEqual([
    "b is on s1 and on s2",
    "z on s2 is not a file that has to run",
    "shard s3 has no files",
    "c is on no shard",
  ]);
});

test("two layouts that hold the same files differ only in where they put them", () => {
  const before = new Map([
    ["1/2", ["a"]],
    ["2/2", ["b", "c"]],
  ]);
  const after = new Map([
    ["1/3", ["c", "a"]],
    ["2/3", ["b"]],
  ]);
  expect(layoutDifference(before, after)).toEqual([]);
  expect(layoutDifference(before, new Map([["1/1", ["a", "b", "d"]]]))).toEqual([
    "c only in the first",
    "d only in the second",
  ]);
});

test("Bun's own shards, balanced by timings, run every file once, with files the timings lack", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-bun-shards-"));
  try {
    const names = Array.from({ length: 11 }, (_, index) => `f${String(index)}.test.ts`);
    for (const name of names) {
      writeFileSync(
        join(dir, name),
        'import { expect, test } from "bun:test";\ntest("x", () => { expect(1).toBe(1); });\n',
      );
    }
    const timings = join(dir, "timings.json");
    const known = Object.fromEntries(
      names.slice(0, 7).map((name, index) => [name, 9000 - index * 1200]),
    );
    writeFileSync(timings, JSON.stringify({ version: 1, files: known }));
    const ran: string[] = [];
    for (const index of [1, 2, 3]) {
      const report = join(dir, `junit-${String(index)}.xml`);
      const result = Bun.spawnSync(
        [
          "bun",
          "test",
          `--shard=${String(index)}/3`,
          `--timings=${timings}`,
          "--reporter=junit",
          `--reporter-outfile=${report}`,
          ...names.map((name) => join(dir, name)),
        ],
        { cwd: dir, stdout: "ignore", stderr: "ignore" },
      );
      expect(result.exitCode).toBe(0);
      const xml = readFileSync(report, "utf8");
      ran.push(...[...xml.matchAll(/<testsuite name="([^"]+\.test\.ts)"/g)].map((m) => m[1] ?? ""));
    }
    expect(
      ran
        .map((file) => file.split("/").at(-1))
        .sort((a, b) => (a ?? "").localeCompare(b ?? "", "en", { numeric: true })),
    ).toEqual([...names].sort((a, b) => a.localeCompare(b, "en", { numeric: true })));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

function git(cwd: string, ...args: string[]): void {
  const run = Bun.spawnSync(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
}

test("the layout at a ref resolves the sibling scripts the ref's file imports", async () => {
  const repo = mkdtempSync(join(tmpdir(), "okm-proof-ref-"));
  try {
    mkdirSync(join(repo, "scripts"));
    writeFileSync(
      join(repo, "scripts", "helper.ts"),
      "export function halves(files: readonly string[]) {\n  const mid = Math.ceil(files.length / 2);\n  return [files.slice(0, mid), files.slice(mid)];\n}\n",
    );
    writeFileSync(
      join(repo, "scripts", "ci-postgres-shards.ts"),
      'import { halves } from "./helper.js";\nexport function postgresShards(_root: string, files: readonly string[]) {\n  return halves(files).map((group, index) => ({ name: `s${String(index + 1)}`, files: group }));\n}\n',
    );
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "x",
    );
    const layout = await layoutAtRef(repo, "HEAD", ["a", "b", "c"]);
    expect(layout).toEqual(
      new Map([
        ["s1", ["a", "b"]],
        ["s2", ["c"]],
      ]),
    );
    expect(await layoutAtRef(repo, "no-such-ref", ["a"])).toBeUndefined();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);

test("a serial lane entry that the suite does not run is a problem", () => {
  const all = POSTGRES_SERIAL_LANE.map((item) => item.file);
  expect(laneProblems(all, new Map([["s1", all]]))).toEqual([]);
  const [first = "", ...rest] = all;
  expect(laneProblems(rest, new Map([["s1", rest]]))).toEqual([
    `${first} is in the serial lane and is not a file that has to run`,
  ]);
});
