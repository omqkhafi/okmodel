/**
 * Three bugs with one cause: the validators and `describe()` read the declared column builders,
 * not the effective column state `schema()` keeps.
 *
 * This file imports nothing new, so it runs against the base too, where each test fails.
 */

import { expect, test } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { timestamps, trait } from "../src/runtime/traits/index.js";
import { validators } from "../src/runtime/validate/index.js";
import { describe } from "../src/tooling/migrate/schema-api.js";

const ledger = table("ledger", {
  id: t.bigint().primaryKey(),
  total: t.numeric(10, 2),
  label: t.text(),
});

test("bug 1: validators(app) follows schema({ defaults: { bigint, numeric } })", async () => {
  const app = schema({ defaults: { bigint: "number", numeric: "number" }, tables: [ledger] });
  const insert = validators(app).ledger.insert;
  const json = insert.jsonSchema() as { properties: Record<string, { type: unknown }> };
  expect(json.properties.id?.type).toBe("integer");
  expect(json.properties.total?.type).toBe("number");
  const body = await insert.validate({ id: 5, total: 12.5, label: "a" });
  expect(body.id).toBe(5);
  expect(body.total).toBe(12.5);
  // The standard path accepts the same body.
  expect(insert["~standard"].validate({ id: 5, total: 12.5, label: "a" })).toHaveProperty("value");
});

test("bug 1: without defaults a bigint is still text on the wire", async () => {
  const app = schema({ tables: [ledger] });
  const insert = validators(app).ledger.insert;
  const json = insert.jsonSchema() as { properties: Record<string, { type: unknown }> };
  expect(json.properties.id?.type).toBe("string");
  expect(await insert.check({ id: "5", total: "1.50", label: "a" })).toEqual([]);
});

const jobs = table("jobs", { id: t.integer().primaryKey(), name: t.text() });

test("bug 2: describe().boundary.hasDefault is true for a trait column with a default", () => {
  const app = schema({ traits: [timestamps()], tables: [jobs] });
  const columns = describe(app).boundary.jobs?.columns;
  expect(columns?.createdAt?.hasDefault).toBe(true);
  expect(columns?.updatedAt?.hasDefault).toBe(true);
  expect(columns?.name?.hasDefault).toBe(false);
});

const audited = trait("audited", { fields: { auditNote: t.text().hidden().nullable() } });

test("bug 3: filters() refuses a hidden column a trait added", () => {
  const app = schema({ traits: [audited], tables: [jobs] });
  expect(() => validators(app).jobs.filters({ allow: { auditNote: ["eq"] } })).toThrow(
    expect.objectContaining({ code: "OKM1123" }),
  );
  expect(() => validators(app).jobs.filters({ sort: ["auditNote"] })).toThrow(
    expect.objectContaining({ code: "OKM1123" }),
  );
});
