import { expect, test } from "bun:test";

import { compare, median, renderSuite, spread } from "./perf-bench-pr.js";
import { PERF_SUITES, parseJsonReport, parseNsLines, suitesFor } from "./perf-suites.js";

// Nothing here times anything. The numbers are fixed inputs to the arithmetic.

test("median and spread of a list", () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 3, 2])).toBe(2.5);
  expect(spread([100, 100, 100])).toBe(0);
  expect(spread([90, 100, 110])).toBeCloseTo(0.2);
  expect(spread([0])).toBe(0);
});

test("a change inside the noise threshold or the spread is noise, a clear one is called", () => {
  const base = new Map([
    ["steady", [100, 100, 100]],
    ["jumpy", [80, 100, 120]],
    ["close", [96, 100, 104]],
    ["gone", [1]],
  ]);
  const head = new Map([
    ["steady", [112, 112, 112]],
    ["jumpy", [112, 112, 112]],
    ["close", [105, 109, 113]],
    ["new", [5]],
  ]);
  const rows = compare(base, head, 0.05);
  expect(rows.map((row) => [row.label, row.verdict])).toEqual([
    ["steady", "slower"],
    ["jumpy", "noise"],
    // +9 percent clears the 5 percent threshold and either spread alone (8 and 7), not the two added.
    ["close", "noise"],
  ]);
  expect(compare(head, base, 0.05)[0]?.verdict).toBe("faster");
  expect(compare(base, new Map([["steady", [102, 102, 102]]]), 0.05)[0]?.verdict).toBe("noise");
});

test("the table names the rounds, the unit, and the verdict", () => {
  const suite = PERF_SUITES.find((candidate) => candidate.id === "uuid-codec");
  const rows = compare(new Map([["decode", [10, 10]]]), new Map([["decode", [20, 20]]]), 0.05);
  const text = renderSuite(suite as NonNullable<typeof suite>, rows, 2).join("\n");
  expect(text).toContain("2 paired rounds");
  expect(text).toContain("| decode | 10.0 | 20.0 | +100.0% | 0% / 0% | slower |");
});

test("the parsers read what the suites print", () => {
  expect(
    parseNsLines(
      "uuid codec decode lowercase (before)  38.0 ns\nuuid codec encode lowercase  75.7 ns\nnoise",
    ),
  ).toEqual({ "uuid codec decode lowercase (before)": 38, "uuid codec encode lowercase": 75.7 });
  const json = JSON.stringify({
    calls: 5,
    ns: { a: 1, b: 2 },
    results: { "5 tables": { root: 3 } },
  });
  expect(parseJsonReport(`warm up\n${json}\n`, "ns")).toEqual({ a: 1, b: 2 });
  expect(parseJsonReport(json, "results")).toEqual({ "5 tables / root": 3 });
  expect(parseJsonReport("no json", "ns")).toEqual({});
});

test("a diff selects only the suites whose hot path it touches", () => {
  expect(suitesFor(["src/dialects/pg/keys.ts"])).toEqual(["uuid-codec"]);
  expect(suitesFor(["src/runtime/ids/okid.ts", "src/runtime/validate/index.ts"])).toEqual([
    "okid",
    "validate",
  ]);
  expect(suitesFor(["src/runtime/client.ts"])).toEqual(["derive"]);
  expect(suitesFor(["docs/size.md", "scripts/entry-cost.ts", "src/runtime/idsx.ts"])).toEqual([]);
  expect(suitesFor([])).toEqual([]);
});
