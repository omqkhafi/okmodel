/**
 * The catalog records a type that only another type uses, and `testing()`
 * creates it on PGlite.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { serializeCatalog } from "../src/contracts/catalog/document.js";
import { composite } from "../src/dialects/pg/composite.js";
import { schema, sql, table, t } from "../src/dialects/pg/index.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { testing } from "../src/tooling/testing/index.js";

test("testing() creates a range only a composite holds, and reads a row back", async () => {
  const span = rangeType("span", { subtype: t.integer() });
  const stay = composite("stay", { s: span });
  const x = table("x", { id: t.integer().primaryKey(), v: stay.nullable() });
  const dir = mkdtempSync(join(tmpdir(), "okm-held-"));
  try {
    const harness = await testing(openPglite({ dataDir: dir }), {
      schema: schema({ tables: [x] }),
    });
    try {
      const s = { lower: 1, upper: 5, lowerInclusive: true, upperInclusive: false, empty: false };
      await harness.db.x.insert({ id: 1, v: { s } });
      expect(await harness.db.x.find({ limit: 2 })).toEqual([
        {
          id: 1,
          v: {
            s: { lower: 1, upper: 5, lowerInclusive: true, upperInclusive: false, empty: false },
          },
        },
      ]);
    } finally {
      await harness.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The names each type object depends on, by type name. */
function typeEdges(built: ReturnType<typeof schema>): Record<string, string[]> {
  const document = JSON.parse(serializeCatalog(built.catalog)) as {
    objects: {
      kind: string;
      identity: { name: string };
      dependencies: { target: { name: string } }[];
    }[];
  };
  return Object.fromEntries(
    document.objects
      .filter((object) => object.kind === "type")
      .map((object) => [object.identity.name, object.dependencies.map((edge) => edge.target.name)]),
  );
}

test("a domain over a range, its multirange, or an array of it depends on the range", () => {
  const span = rangeType("span", { subtype: t.integer() });
  const under = t.domain("under", span, sql`lower(VALUE) > 0`);
  const x = table("x", {
    id: t.integer().primaryKey(),
    a: under.nullable(),
    b: t.domain("over", under, sql`upper(VALUE) > 0`).nullable(),
    c: t.domain("many", span.multi(), sql`lower(VALUE) > 0`).nullable(),
    d: t.domain("list", span.array(), sql`cardinality(VALUE) > 0`).nullable(),
  });
  expect(typeEdges(schema({ tables: [x] }))).toEqual({
    list: ["span"],
    many: ["span"],
    over: ["under"],
    span: [],
    under: ["span"],
  });
});

test("a type a column names keeps that column's provenance when another type holds it too", () => {
  const span = rangeType("span", { subtype: t.integer() });
  const stay = composite("stay", { s: span });
  // `a_table` holds the range and comes first. `b_table` names it, so that one declares it.
  const holder = table("a_table", { id: t.integer().primaryKey(), v: stay.nullable() });
  const named = table("b_table", { id: t.integer().primaryKey(), v: span.nullable() });
  const range = schema({ tables: [holder, named] }).catalog.objects.find(
    (object) => object.kind === "type" && object.identity.name === "span",
  );
  expect(range?.provenance.name).toBe("b_table");
});

test("one enum name under two ranges has one label list", () => {
  const one = rangeType("one", { subtype: t.enum("mood", ["a", "b"]) });
  const two = rangeType("two", { subtype: t.enum("mood", ["a", "c"]) });
  const x = table("x", { id: t.integer().primaryKey(), a: one.nullable(), b: two.nullable() });
  expect(() => schema({ tables: [x] }).catalog).toThrow("One enum has one label list");
});

test("a range renamed under a domain is refused for the base type, not for the catalog", () => {
  const made = (name: string, renamedFrom?: string) => {
    const span = rangeType(name, {
      subtype: t.integer(),
      ...(renamedFrom === undefined ? {} : { renamedFrom }),
    });
    const over = t.domain("over", span, sql`lower(VALUE) > 0`);
    const x = table("x", { id: t.integer().primaryKey(), v: over.nullable() });
    return schema({ tables: [x] }).catalog;
  };
  expect(() =>
    planMigration({
      before: made("span"),
      after: made("period", "span"),
      renames: [
        {
          kind: "range",
          from: "span",
          to: "period",
          multirangeFrom: "span_multirange",
          multirangeTo: "period_multirange",
        },
      ],
    }),
  ).toThrow("cannot change its base type");
});
