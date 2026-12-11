/**
 * `.default(null)` on a nullable column is no default clause.
 *
 * PostgreSQL stores no default for it, so the plan prints none and the catalog is the catalog of the
 * column without `.default(null)`. The hash is the same for every column type, and the insert type
 * keeps the column optional.
 */

import { expect, test } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import { schema, t, table, sql as sqlText } from "../src/dialects/pg/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { catalog } from "../src/contracts/catalog/build.js";

const COLUMNS = {
  timestamptz: () => t.timestamptz().nullable(),
  timestamp: () => t.timestamp().nullable(),
  date: () => t.date().nullable(),
  text: () => t.text().nullable(),
  integer: () => t.integer().nullable(),
  jsonb: () => t.jsonb().nullable(),
  uuid: () => t.uuid().nullable(),
} as const;

for (const [name, make] of Object.entries(COLUMNS)) {
  test(`${name}: .default(null) prints no DEFAULT and has the hash of the column without it`, () => {
    const plain = schema({ tables: [table("things", { id: t.identity(), at: make() })] });
    const nulled = schema({
      tables: [
        table("things", {
          id: t.identity(),
          at: (make() as unknown as { default(value: null): ReturnType<typeof make> }).default(
            null,
          ),
        }),
      ],
    });
    expect(catalogHash(nulled.catalog)).toBe(catalogHash(plain.catalog));
    const sql = planMigration({ before: catalog([]), after: nulled.catalog, name: "x" })
      .steps.map((step) => step.sql)
      .join("\n");
    expect(sql).not.toMatch(/default/i);
  });
}

test("a snapshot that kept `default NULL` plans nothing against the column without it", () => {
  const legacy = schema({
    tables: [
      table("things", {
        id: t.identity(),
        at: t
          .timestamptz()
          .nullable()
          .default(sqlText`NULL`),
      }),
    ],
  });
  const current = schema({
    tables: [table("things", { id: t.identity(), at: t.timestamptz().nullable().default(null) })],
  });
  const steps = planMigration({ before: legacy.catalog, after: current.catalog, name: "x" }).steps;
  expect(steps.map((step) => step.sql)).toEqual([]);
});
