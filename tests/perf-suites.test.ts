/**
 * `PERF.md` and `scripts/perf-suites.ts` describe the same suites.
 *
 * This asserts structure only: ids, files, and the documented map. It never times anything.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PERF_SUITES } from "../scripts/perf-suites.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
const perf = readFileSync(join(root, "PERF.md"), "utf8");

test("every suite is in PERF.md, with the paths that select it", () => {
  for (const suite of PERF_SUITES) {
    expect(perf).toContain(`\`${suite.id}\``);
    for (const path of suite.paths) expect(perf).toContain(path);
  }
});

test("every suite's script and every hot path it names exist", () => {
  const ids = PERF_SUITES.map((suite) => suite.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const suite of PERF_SUITES) {
    expect(existsSync(join(root, suite.argv[1] ?? "missing"))).toBe(true);
    for (const path of suite.paths) expect(existsSync(join(root, path))).toBe(true);
    expect(suite.noise).toBeGreaterThan(0);
  }
});

test("a suite needs no database", () => {
  for (const suite of PERF_SUITES) {
    const source = readFileSync(join(root, suite.argv[1] ?? "missing"), "utf8");
    expect(source).not.toMatch(/primaryUrl|openPostgres|postgres\(/);
  }
});
