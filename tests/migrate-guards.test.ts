/**
 * Class claims, and the history gaps apply can see without a SQL hash.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { appliedHistoryGap } from "../src/tooling/migrate/applied-history.js";
import { actedClass } from "../src/tooling/migrate/acted-class.js";
import { parsePlan } from "../src/tooling/migrate/plan.js";

const DROP = "alter table notes drop column name";

test("an unknown class names the file, the line, and the three values", () => {
  const error = catchPlan("-- class: contarct\n-- name: bad\n");
  expect(error).toBeInstanceOf(OkmError);
  if (!(error instanceof OkmError)) return;
  expect(error.code).toBe("OKM1953");
  expect(error.message).toContain("0002_drop.sql");
  expect(error.message).toContain("line 1");
  expect(error.message).toContain("expand, contract, or unclassified");
  expect(error.message).toContain("contarct");
});

test("a misspelled step class is refused on that line", () => {
  const error = catchPlan(`-- class: contract\n-- name: drop\n\n-- class: contarct\n${DROP};\n`);
  expect(error).toBeInstanceOf(OkmError);
  if (!(error instanceof OkmError)) return;
  expect(error.code).toBe("OKM1953");
  expect(error.message).toContain("line 4");
});

test("a step labelled expand whose SQL drops a column stays contract", () => {
  const plan = parsePlan(
    [
      "-- class: expand",
      "-- name: drop",
      "",
      "-- class: expand",
      "-- kind: drop-column",
      "-- action: ddl",
      `${DROP};`,
      "",
    ].join("\n"),
    "0002_drop.sql",
  );
  expect(plan.steps[0]?.class).toBe("expand");
  expect(plan.class).toBe("expand");
  const step = plan.steps[0];
  if (step === undefined) throw new Error("missing step");
  expect(actedClass(step)).toBe("contract");
});

test("a headerless statement stays unclassified, and expand SQL stays expand", () => {
  const raw = parsePlan("-- class: expand\n-- name: raw\n\ncreate table notes (id integer);\n");
  expect(raw.steps[0]?.class).toBe("unclassified");
  const labelled = parsePlan(
    "-- class: expand\n-- name: add\n\n-- class: expand\n-- kind: create-table\ncreate table notes (id integer);\n",
  );
  expect(labelled.steps[0]?.class).toBe("expand");
});

test("history gaps leave an ahead id and a sibling number alone", () => {
  expect(appliedHistoryGap(["0001_init"], ["0009_future"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init"], ["0002_add"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init", "0002_add"], ["provisioned@0002_add"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init"], ["restamp-1", "0001_init"])).toBeUndefined();
  expect(appliedHistoryGap(["0002_a", "0002_b"], ["0002_b"])).toBeUndefined();
  expect(appliedHistoryGap(["0001_init", "0003_next"], ["0001_init", "0002_gone"])).toEqual({
    kind: "missing",
    id: "0002_gone",
  });
  expect(
    appliedHistoryGap(["0001_init", "0001b_early", "0002_add"], ["0001_init", "0002_add"]),
  ).toEqual({
    kind: "order",
    id: "0001b_early",
    applied: "0002_add",
  });
});

function catchPlan(text: string): unknown {
  try {
    parsePlan(text, "0002_drop.sql");
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}
