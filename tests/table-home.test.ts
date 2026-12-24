/**
 * The planner steps with no CLI case in `table-home-pg.test.ts`, for a table
 * that declares a `namespace`.
 */

import { expect, test } from "bun:test";

import type { Catalog, ConstraintObject } from "../src/contracts/catalog/types.js";
import { schema, sql, table, t } from "../src/dialects/pg/index.js";
import { declaredPlacement, placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

/** The catalog with each table in the schema its `namespace` names, as the CLI places it. */
function shape(subtype: "integer" | "bigint"): Catalog {
  const span =
    subtype === "integer"
      ? rangeType("span", { subtype: t.integer() })
      : rangeType("span", { subtype: t.bigint() });
  const declared = schema({
    tables: [
      table(
        "w",
        { id: t.integer(), during: span },
        {
          namespace: "app",
          unique: { w_id: ["id"] },
          checks: { pos: (c) => sql`${c.id} > 0` },
        },
      ),
    ],
  });
  const { functions, tables } = declaredPlacement(declared);
  return placeCatalog(declared.catalog, "public", new Map(), functions, tables);
}

function withConstraints(source: Catalog, patch: Partial<ConstraintObject["definition"]>): Catalog {
  return {
    ...source,
    objects: source.objects.map((object) =>
      object.kind === "constraint"
        ? { ...object, definition: { ...object.definition, ...patch } }
        : object,
    ),
  };
}

function statements(before: Catalog, after: Catalog): readonly string[] {
  return planMigration({
    before,
    after,
    name: "home",
    placed: true,
    confirmTypeChanges: true,
  }).steps.map((step) => step.sql);
}

/** Every `alter table` the plan writes. */
function altered(before: Catalog, after: Catalog): readonly string[] {
  return statements(before, after).filter((text) => /\balter table\b/.test(text));
}

test("a deferrable change and a check that stops being enforced name the table's schema", () => {
  const before = shape("integer");
  for (const patch of [
    { deferrable: true, initially: "deferred" as const },
    { enforced: false as const },
  ]) {
    const found = altered(before, withConstraints(before, patch));
    expect(found.length).toBeGreaterThan(0);
    for (const text of found) expect(text).toContain('alter table "app"."w"');
  }
});

test("a range swap rewrites the column of the table in its schema, and keeps the type's", () => {
  const found = statements(shape("integer"), shape("bigint"));
  expect(found).toContain(
    'alter table "app"."w" alter column "during" type "public"."span_okm_new" using "during"::text::"public"."span_okm_new"',
  );
  expect(found.filter((text) => text.includes('"public"."w"'))).toEqual([]);
});
