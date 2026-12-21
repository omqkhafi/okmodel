import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { PR_CHECK_STEPS, formatTimings, pinnedBunRefusal, runPrCheck } from "./pr-check.js";
import { repoRoot } from "./root.js";

test("the gates run in the documented order and the baseline gates name an update", () => {
  const names = PR_CHECK_STEPS.map((step) => step.name);
  expect(names[0]).toBe("format:check");
  expect(names.indexOf("build")).toBeLessThan(names.indexOf("entry-cost"));
  expect(names.at(-1)).toBe("size");
  for (const name of ["entry-cost", "pack-contract"]) {
    expect(PR_CHECK_STEPS.find((step) => step.name === name)?.update).toContain("scripts/");
  }
});

test("timings list each step and a total", () => {
  expect(
    formatTimings([
      ["lint", 1500],
      ["build", 2500],
    ]),
  ).toEqual(["lint   1.5s", "build  2.5s", "total  4.0s"]);
});

test("a Bun that differs from .bun-version is refused before any gate runs", () => {
  const root = repoRoot();
  const message = pinnedBunRefusal("0.0.1", root);
  expect(message).toContain("0.0.1");
  expect(message).toContain("bun-v");
  expect(message).toContain('curl -fsSL https://bun.sh/install | bash -s "bun-v');
  const gates = [{ name: "never", argv: ["false"] }];
  expect(runPrCheck(gates, "0.0.1")).toBe(1);
});

test("the pinned Bun passes the refusal check", () => {
  const root = repoRoot();
  const pinned = readFileSync(join(root, ".bun-version"), "utf8").trim().replace(/^v/, "");
  expect(pinnedBunRefusal(pinned, root)).toBeUndefined();
  expect(runPrCheck([], pinned)).toBe(0);
});
