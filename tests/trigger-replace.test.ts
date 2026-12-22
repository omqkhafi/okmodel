/**
 * A changed trigger is one `create or replace trigger` step, class expand. It is
 * dropped and created only when a replace cannot do it.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { staticNamespace } from "../src/contracts/catalog/identity.js";
import { column, table } from "../src/contracts/catalog/object.js";
import { functionObject, triggerObject } from "../src/contracts/catalog/routine.js";
import type { CatalogObject } from "../src/contracts/catalog/types.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const namespace = staticNamespace("public");
const provenance = { origin: "file", name: "schema.ts" } as const;
const parent = { namespace, name: "notes" };

const touch = (name: string) =>
  functionObject({
    namespace,
    name,
    returns: "trigger",
    language: "plpgsql",
    body: "begin return null; end",
    volatility: "volatile",
    security: "invoker",
    provenance,
  });

const trigger = (patch: Partial<Parameters<typeof triggerObject>[0]> = {}) =>
  triggerObject({
    parent,
    name: "touch",
    timing: "after",
    events: ["update"],
    level: "statement",
    calls: { namespace, name: "f", argTypes: [] },
    provenance,
    ...patch,
  });

function app(objects: readonly CatalogObject[], partitioned = false) {
  return catalog([
    table({
      namespace,
      name: "notes",
      provenance,
      ...(partitioned ? { partition: { strategy: "range", columns: ["id"] } as never } : {}),
    }),
    column({ parent, name: "id", dataType: "integer", nullable: false, provenance }),
    column({ parent, name: "title", dataType: "text", nullable: false, provenance }),
    ...objects,
  ]);
}

function kinds(before: ReturnType<typeof app>, after: ReturnType<typeof app>): string[] {
  return planMigration({ before, after, name: "change" })
    .steps.map((step) => `${step.kind ?? ""} ${step.class}`)
    .filter((line) => line.includes("trigger"));
}

const replaced = ["replace-trigger expand"];
const recreated = ["drop-trigger contract", "create-trigger expand"];

test("a changed definition is replaced in place, after the function it now calls", () => {
  const before = app([touch("f"), trigger()]);
  const after = app([
    touch("f"),
    touch("g"),
    trigger({
      calls: { namespace, name: "g", argTypes: [] },
      referencing: { new: "rows" },
    }),
  ]);
  const plan = planMigration({ before, after, name: "change" });
  expect(plan.steps.map((step) => step.kind)).toEqual(["create-function", "replace-trigger"]);
  expect(plan.steps[1]).toMatchObject({ class: "expand", lock: "SHARE ROW EXCLUSIVE" });
  expect(plan.steps[1]?.sql).toStartWith(`create or replace trigger "touch" after update on`);
});

test("it is dropped and created when the plan drops the function it called", () => {
  const before = app([touch("f"), trigger()]);
  const after = app([touch("g"), trigger({ calls: { namespace, name: "g", argTypes: [] } })]);
  expect(kinds(before, after)).toEqual(recreated);
});

test("a row trigger becoming a statement trigger is replaced, except on a partitioned table", () => {
  const before = (partitioned: boolean) =>
    app([touch("f"), trigger({ level: "row" })], partitioned);
  const after = (partitioned: boolean) => app([touch("f"), trigger()], partitioned);
  expect(kinds(before(false), after(false))).toEqual(replaced);
  expect(kinds(before(true), after(true))).toEqual(recreated);
  expect(kinds(after(true), before(true))).toEqual(replaced);
});
