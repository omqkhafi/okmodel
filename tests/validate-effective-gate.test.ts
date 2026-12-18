/**
 * The validation gate reads the effective columns `schema()` built, not the declared builders.
 *
 * No database. A column a trait adds and has no default for is required and not null, through
 * `validators(app)` and through a write, and one table value in two schemas has one gate each.
 */

import { expect, test } from "bun:test";

import { t, schema, table } from "../src/dialects/pg/index.js";
import { effectiveTable } from "../src/dialects/pg/constraint-index.js";
import { trait } from "../src/runtime/traits/index.js";
import { validationGate } from "../src/runtime/validate/places.js";
import { v, validators } from "../src/runtime/validate/index.js";
import { rejection, stubClient } from "./validate-support.js";

const ID = "11111111-1111-4111-8111-111111111111";

const owned = trait("owned", { fields: { owner: t.text() } });
const labelled = trait("labelled", {
  fields: { label: t.text().default("none") },
});

function notes() {
  return table("notes", {
    id: t.uuid().primaryKey(),
    title: t.text().validate([v.min(1, "short")]),
  });
}

type Result = { readonly issues?: readonly { readonly message: string }[] };
async function messages(validator: unknown, body: unknown): Promise<string[]> {
  const out = (await (validator as { "~standard": { validate(value: unknown): unknown } })[
    "~standard"
  ].validate(body)) as Result;
  return (out.issues ?? []).map((issue) => issue.message);
}

test("validators(app) reports required for a non-null trait column without a default", async () => {
  const built = schema({ tables: [notes()], traits: [owned] });
  const issues = await messages(validators(built).notes.insert, {
    id: ID,
    title: "a",
  });
  expect(issues).toEqual(["required"]);
});

test("a write reports required for a non-null trait column without a default", async () => {
  const db = stubClient(schema({ tables: [notes()], traits: [owned] }));
  const bad = await rejection(db.notes.insert({ id: ID, title: "a" } as never));
  expect(bad.code).toBe("OKM1200");
  expect(bad.message).toContain("owner");
});

test("one table value in two schemas gets its own gate in each", () => {
  const shared = notes();
  const withOwner = schema({ tables: [shared], traits: [owned] });
  const withLabel = schema({ tables: [shared], traits: [labelled] });
  const held = (app: object) => effectiveTable(app, "notes")?.byField as never;
  const first = validationGate(shared, held(withOwner));
  const second = validationGate(shared, held(withLabel));
  expect(first).not.toBe(second);
  expect(first.required).toContain("owner");
  expect(second.required).not.toContain("label");
  expect(second.required).not.toContain("owner");
  expect(validationGate(shared, held(withOwner))).toBe(first);
});
