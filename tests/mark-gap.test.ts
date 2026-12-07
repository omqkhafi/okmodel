/**
 * A provision mark whose file is gone stops apply only when a replay would
 * start at or before it.
 */

import { expect, test } from "bun:test";

import { markGap, markGapBlocks } from "../src/tooling/migrate/siblings.js";

test("a gone mark stops a pending file at or before its number", () => {
  const gap = markGap(["0001_init", "0002_add_both"], ["provisioned@0002_add_priority"]);
  expect(gap).toEqual({ kind: "gone", marked: "0002_add_priority" });
  if (gap === undefined) return;
  expect(markGapBlocks(gap, ["0001_init", "0002_add_both"])).toBe(true);
  // A renamed file keeps its number.
  expect(markGapBlocks(gap, ["0002_add_both"])).toBe(true);
});

test("a gone mark does not stop the next migration after it", () => {
  const gap = markGap(["0002_require_label"], ["provisioned@0001_init"]);
  expect(gap).toEqual({ kind: "gone", marked: "0001_init" });
  if (gap === undefined) return;
  expect(markGapBlocks(gap, ["0002_require_label"])).toBe(false);
  expect(markGapBlocks(gap, [])).toBe(false);
});

test("a sibling gap always stops", () => {
  const gap = markGap(["0001_init", "0002_a", "0002_b"], ["provisioned@0002_a"]);
  expect(gap).toEqual({ kind: "sibling", marked: "0002_a", missing: ["0002_b"] });
  if (gap === undefined) return;
  expect(markGapBlocks(gap, [])).toBe(true);
});
