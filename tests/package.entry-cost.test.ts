/**
 * The per-entry cost gates run on the real `dist/`.
 *
 * `bun ./scripts/entry-cost.ts` is the same check. The negative proofs, which
 * plant a change in a copy, are in `package.entry-cost-plants.test.ts`.
 */

import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readDist } from "../scripts/dist-graph.js";
import {
  checkEntryCost,
  ENTRY_COST_DIR,
  ENTRY_COST_FILES,
  entryCostSummary,
  measureEntries,
  renderEntries,
} from "../scripts/entry-cost.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
const built = existsSync(join(root, "dist"));
const CI = process.env.CI === "true" || process.env.CI === "1";
// A local run without `bun run build` skips. CI never does: the build job runs first.
const distTest = built || CI ? test : test.skip;

distTest(
  "no runtime entry reaches a forbidden module and no dialect-free file reaches a dialect",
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

/** A copy of `package.json`, `dist/`, `src/`, and the baselines, to plant a change in. */
function copyOfRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-entry-cost-real-"));
  writeFileSync(join(dir, "package.json"), readFileSync(join(root, "package.json"), "utf8"));
  cpSync(join(root, "dist"), join(dir, "dist"), { recursive: true });
  cpSync(join(root, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(root, ENTRY_COST_DIR), join(dir, ENTRY_COST_DIR), { recursive: true });
  // The traced app imports the driver packages from `dist/`.
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

// Baselines report. A stale `entries.txt` and a stale load list differ from `dist`, print a report,
// and pass. The blocking side (a forbidden module, a dialect leak) is planted in
// `package.entry-cost-plants.test.ts`.
distTest(
  "stale baselines pass the check and are reported as drift",
  () => {
    const dir = copyOfRepo();
    try {
      const entries = join(dir, ENTRY_COST_DIR, ENTRY_COST_FILES.entries);
      const lines = readFileSync(entries, "utf8").split("\n");
      const dropped = lines.findIndex((line) => line.startsWith("  "));
      expect(dropped).toBeGreaterThan(-1);
      lines.splice(dropped, 1);
      writeFileSync(entries, lines.join("\n"));
      const bun = join(dir, ENTRY_COST_DIR, ENTRY_COST_FILES.bun);
      writeFileSync(bun, `${readFileSync(bun, "utf8")}shared/not-a-real-file\n`);

      const found = checkEntryCost(dir, { runtimes: ["bun"] });
      expect(found.problems).toEqual([]);
      expect(found.drift.some((line) => line.includes(" gains 1 file"))).toBe(true);
      // One line names every gone file, so another stale id may sort before this one.
      expect(
        found.drift.some(
          (line) => line.includes("no longer loads") && line.includes("shared/not-a-real-file"),
        ),
      ).toBe(true);

      const summary = entryCostSummary(dir).join("\n");
      expect(summary).toContain("## Entry cost (report only)");
      expect(summary).toContain("| # | drift |");
      expect(summary).not.toContain("Blocking findings");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

distTest("the summary never throws: a repository that cannot be measured is one line", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-entry-cost-empty-"));
  try {
    const lines = entryCostSummary(dir);
    expect(lines.at(-1)).toContain("Not measured:");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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
