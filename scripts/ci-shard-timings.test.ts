/**
 * Timings that balance the CI shards: read, written, and taken from job logs.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  durationsFromLog,
  formatTimings,
  median,
  medianWeight,
  missingSummary,
  missingTimings,
  parseTimings,
  readTimings,
  refreshTimings,
  timingsLine,
  timingsPath,
} from "./ci-shard-timings.js";
import { discoverTestFiles } from "./postgres-suite.js";
import { repoRoot } from "./root.js";

const measured = (files: Record<string, number>): string =>
  `${JSON.stringify({ version: 1, files }, null, 2)}\n`;

const LOG = `\uFEFF2026-12-07T13:15:00.0000000Z ##[group]Run bun ./scripts/ci-timings.ts
2026-12-07T13:15:02.0000000Z ##[group]tests/a.test.ts:
2026-12-07T13:15:03.0000000Z ##[endgroup]
2026-12-07T13:15:17.0000000Z ${timingsLine(measured({ "tests/a.test.ts": 10250, "tests/b-pg.test.ts": 3000 }))}\r
`;

test("a job log gives the times of its timings line, and nothing from its log groups", () => {
  expect([...durationsFromLog(LOG)]).toEqual([
    ["tests/a.test.ts", 10250],
    ["tests/b-pg.test.ts", 3000],
  ]);
  expect(durationsFromLog("2026-12-07T13:15:02.0000000Z ##[group]tests/a.test.ts:\n").size).toBe(0);
});

test("a file that a log times twice keeps its longer time", () => {
  const twice = `${LOG}${timingsLine(measured({ "tests/a.test.ts": 5 }))}\n`;
  expect(durationsFromLog(twice).get("tests/a.test.ts")).toBe(10250);
});

test("the timings line is one line, and only Bun's format makes one", () => {
  expect(timingsLine(measured({ a: 1 }))).toBe('okm-timings: {"version":1,"files":{"a":1}}');
  expect(() => timingsLine('{"version":2,"files":{}}')).toThrow(/version 1/);
});

test("median takes the middle, or the mean of the middle two", () => {
  expect(median([5, 1, 3])).toBe(3);
  expect(median([4, 1, 3, 10])).toBe(3.5);
  expect(() => median([])).toThrow(/nothing/);
});

test("timings round-trip in sorted order, one file per line", () => {
  const timings = new Map([
    ["tests/z.test.ts", 5],
    ["tests/a.test.ts", 1234.4],
  ]);
  const text = formatTimings(timings);
  expect(text).toBe(
    '{\n  "version": 1,\n  "files": {\n    "tests/a.test.ts": 1234,\n    "tests/z.test.ts": 5\n  }\n}\n',
  );
  expect([...parseTimings(text)]).toEqual([
    ["tests/a.test.ts", 1234],
    ["tests/z.test.ts", 5],
  ]);
});

test("parseTimings refuses anything but Bun's version 1 format", () => {
  expect(() => parseTimings('{"version":2,"files":{}}')).toThrow(/version 1/);
  expect(() => parseTimings('{"version":1,"files":{"a":"slow"}}')).toThrow(/duration/);
  expect(() => parseTimings('{"version":1,"files":{"a":-1}}')).toThrow(/duration/);
  expect(() => parseTimings("null")).toThrow(/version 1/);
});

test("a refresh takes the median per file, keeps the old time of a file it did not see, and drops a deleted file", () => {
  const previous = new Map([
    ["tests/a.test.ts", 100],
    ["tests/old.test.ts", 7],
    ["tests/gone.test.ts", 9],
  ]);
  const samples = [
    new Map([
      ["tests/a.test.ts", 1000],
      ["tests/new.test.ts", 50],
    ]),
    new Map([["tests/a.test.ts", 3000]]),
    new Map([["tests/a.test.ts", 2000]]),
  ];
  const next = refreshTimings(previous, samples, (file) => file !== "tests/gone.test.ts");
  expect([...next].sort(([left], [right]) => left.localeCompare(right))).toEqual([
    ["tests/a.test.ts", 2000],
    ["tests/new.test.ts", 50],
    ["tests/old.test.ts", 7],
  ]);
});

test("a file with no timing is listed, and weighs the median of the files that have one", () => {
  const timings = new Map([
    ["a", 10],
    ["b", 30],
    ["c", 20],
  ]);
  const files = ["a", "b", "c", "d", "e"];
  expect(missingTimings(files, timings)).toEqual(["d", "e"]);
  expect(medianWeight(files, timings)).toBe(20);
  expect(medianWeight(["x"], new Map())).toBe(1);
  expect(missingSummary("suite / s1", [], 20)).toBe("");
  expect(missingSummary("suite / s1", ["d"], 20000)).toContain("- `d`");
});

test("the committed timings are valid, and name test files that exist", () => {
  const root = repoRoot();
  for (const kind of ["postgres", "changed"] as const) {
    expect(existsSync(timingsPath(root, kind)), kind).toBe(true);
    const timings = readTimings(root, kind);
    expect(timings.size, kind).toBeGreaterThan(0);
    for (const file of timings.keys()) expect(existsSync(join(root, file)), file).toBe(true);
    expect(
      readFileSync(timingsPath(root, kind), "utf8"),
      `${kind} is written as a refresh writes it`,
    ).toBe(formatTimings(timings));
  }
  const files = new Set(discoverTestFiles(root));
  for (const file of readTimings(root, "changed").keys()) expect(files.has(file), file).toBe(true);
});
