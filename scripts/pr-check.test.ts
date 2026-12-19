import { expect, test } from "bun:test";

import { PR_CHECK_STEPS, formatTimings } from "./pr-check.js";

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
