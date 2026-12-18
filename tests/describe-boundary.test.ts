/**
 * `describe(schema).boundary`: column facts and validation issue keys.
 *
 * No database. The facts sit outside the catalog.
 */

import { expect, test } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { buildCatalog, describe } from "../src/tooling/migrate/schema-api.js";
import { v } from "../src/runtime/validate/index.js";
import { effectiveTable } from "../src/dialects/pg/constraint-index.js";
import { validationGate } from "../src/runtime/validate/places.js";

const notes = table(
  "notes",
  {
    id: t.uuid().primaryKey().default("11111111-1111-4111-8111-111111111111"),
    title: t.varchar(40).validate([v.trim(), v.min(1, "title_required")]),
    status: t.text().picklist(["draft", "live"]),
    email: t
      .text()
      .nullable()
      .validate([v.lowercase(), v.email("email_invalid")]),
    secret: t.text().sensitive().nullable(),
    token: t.text().hidden().nullable(),
    locked: t.text().guarded().nullable(),
    seen: t.boolean().nullable(),
    qty: t.integer().default(1),
    at: t.timestamptz().nullable(),
    day: t.date().nullable(),
  },
  { validate: [v.rule(() => true, "title", "row_bad")] },
);

const off = table("off", { name: t.text() });
const built = schema({ tables: [notes, off] });

test("describe reports the flags, defaults, time mode, and issue keys per column", () => {
  const columns = describe(built).boundary.notes?.columns;
  if (columns === undefined) throw new Error("expected notes");
  expect(columns.token?.hidden).toBe(true);
  expect(columns.title?.hidden).toBe(false);
  expect(columns.secret?.sensitive).toBe(true);
  expect(columns.locked?.guarded).toBe(true);
  expect(columns.id?.hasDefault).toBe(true);
  expect(columns.qty?.hasDefault).toBe(true);
  expect(columns.title?.hasDefault).toBe(false);
  expect(columns.day?.time).toBe("iso");
  expect(columns.at?.time).toBe("iso");
  expect(columns.title?.time).toBeUndefined();
  expect(columns.title?.issues).toEqual(["required", "title_required", "too_long", "type"]);
  expect(columns.email?.issues).toEqual(["email_invalid", "type"]);
  expect(columns.status?.issues).toEqual(["picklist", "required", "type"]);
  expect(columns.qty?.issues).toEqual(["integer_range", "required", "type"]);
  expect(columns.id?.issues).toEqual(["required", "type", "uuid"]);
});

test("the time mode follows the schema default", () => {
  const temporal = schema({ tables: [notes], defaults: { time: "temporal" } });
  expect(describe(temporal).boundary.notes?.columns.at?.time).toBe("temporal");
  expect(describe(temporal).boundary.notes?.columns.day?.time).toBe("temporal");
});

test("the keys of row rules are listed and a table with no rule lists none", () => {
  const described = describe(built).boundary;
  expect(described.notes?.row).toEqual(["row_bad"]);
  expect(described.off?.row).toEqual([]);
  // `validators(app)` serves every table, so a table with no rule still lists
  // what its column types imply. It does not validate its writes.
  expect(described.off?.columns.name?.issues).toEqual(["required", "type"]);
});

test("the facts are outside the catalog: the hash and buildCatalog do not change", () => {
  const description = describe(built);
  expect(catalogHash(buildCatalog(description))).toBe(catalogHash(built.catalog));
  const bare = { ...description } as Record<string, unknown>;
  delete bare.boundary;
  expect(catalogHash(buildCatalog(bare as never))).toBe(catalogHash(built.catalog));
  const again = buildCatalog(JSON.parse(JSON.stringify(description)));
  expect(catalogHash(again)).toBe(catalogHash(built.catalog));
});

test("the facts survive JSON, and a second describe(schema) matches", () => {
  const description = describe(built);
  expect(describe(built).boundary).toEqual(description.boundary);
  expect(JSON.parse(JSON.stringify(description)).boundary).toEqual(description.boundary);
  expect(catalogHash(buildCatalog(JSON.parse(JSON.stringify(description))))).toBe(
    catalogHash(built.catalog),
  );
});

test("a column named __proto__ does not break describe, and the gate keeps its rule and picklist", () => {
  const hostile = table("hostile", {
    id: t.uuid().primaryKey().default("11111111-1111-4111-8111-111111111111"),
    ["__proto__"]: t
      .text()
      .picklist(["a", "b"])
      .validate([v.min(1, "proto_short")]),
    plain: t.text(),
  });
  const built = schema({ tables: [hostile] });
  const facts = describe(built).boundary?.hostile;
  expect(facts?.columns.plain?.issues).toEqual(["required", "type"]);
  const gate = validationGate(hostile, effectiveTable(built, "hostile")?.byField as never);
  expect(Object.getOwnPropertyDescriptor(gate.pick, "__proto__")?.value).toEqual(["a", "b"]);
  expect(Object.getOwnPropertyDescriptor(gate.fields, "__proto__")?.value).toHaveLength(1);
});
