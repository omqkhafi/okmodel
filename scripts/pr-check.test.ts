import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import {
  PR_CHECK_STEPS,
  failureAdvice,
  formatTimings,
  pinnedBunRefusal,
  runPrCheck,
} from "./pr-check.js";
import { repoRoot } from "./root.js";

test("the gates run in the documented order and the baseline gates name an update", () => {
  const names = PR_CHECK_STEPS.map((step) => step.name);
  expect(names[0]).toBe("format:check");
  expect(names.indexOf("build")).toBeLessThan(names.indexOf("entry-cost"));
  expect(names.at(-1)).toBe("size");
  expect(PR_CHECK_STEPS.find((step) => step.name === "pack-contract")?.update).toContain(
    "scripts/",
  );
});

test("entry-cost names no update command: a stale baseline is report-only there", () => {
  const step = PR_CHECK_STEPS.find((candidate) => candidate.name === "entry-cost");
  expect(step?.update).toBeUndefined();
  const advice = failureAdvice(step as NonNullable<typeof step>).join("\n");
  expect(advice).toContain("never fails this gate");
  expect(advice).toContain("forbidden module");
  expect(advice).toContain("dialect");
  // The cross-cutting step says the same instead of sending the agent to update a baseline.
  const cross = PR_CHECK_STEPS.find((candidate) => candidate.name === "cross-cutting tests");
  expect(cross?.update).toContain("report-only");
  expect(cross?.update).not.toContain("entry-cost.ts update");
});

test("a gate with an update command tells the person to read the diff", () => {
  const advice = failureAdvice({ name: "x", argv: ["x"], update: "bunx oxfmt" }).join("\n");
  expect(advice).toContain("bunx oxfmt");
  expect(advice).toContain("Do not update blindly");
  expect(failureAdvice({ name: "y", argv: ["y"] })).toEqual([]);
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
