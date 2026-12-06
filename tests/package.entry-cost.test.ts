/**
 * The per-entry cost gates run on the real `dist/`.
 *
 * `bun ./scripts/entry-cost.ts` is the same check. The negative proofs, which
 * plant a change in a copy, are in `package.entry-cost-plants.test.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { readDist } from "../scripts/dist-graph.js";
import { checkEntryCost, measureEntries, renderEntries } from "../scripts/entry-cost.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
const built = existsSync(join(root, "dist"));
const CI = process.env.CI === "true" || process.env.CI === "1";
// A local run without `bun run build` skips. CI never does: the build job runs first.
const distTest = built || CI ? test : test.skip;

distTest(
  "every public entry, the forbidden modules, the load lists, and the dialect-free list hold",
  () => {
    const started = performance.now();
    const found = checkEntryCost(root);
    expect(found.problems).toEqual([]);
    // The gates share one CI step with the cross-cutting tests. They stay well under a minute.
    expect(performance.now() - started).toBeLessThan(60_000);
  },
  // The default 5 s kills the traced app on a slow runner. The gates have a 60 s budget.
  60_000,
);

distTest("two runs write the same baseline", () => {
  const first = renderEntries(measureEntries(root, readDist(join(root, "dist"))));
  const second = renderEntries(measureEntries(root, readDist(join(root, "dist"))));
  expect(second).toBe(first);
  expect(first).not.toContain(root);
});

// An app that never calls watch() or partition() loads no file of either feature.
// The forbidden-module rules prove it on `dist`; this pins the committed load lists.
test("the featureless load lists name no watch or partition feature file", () => {
  for (const runtime of ["node", "bun"]) {
    const list = readFileSync(
      join(root, `tests/fixtures/entry-cost/featureless-${runtime}.txt`),
      "utf8",
    );
    expect(list).not.toMatch(/watch|partition/);
  }
});
