/**
 * `describe` / `buildCatalog` round trip, without a database.
 */

import { expect, test } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { extension } from "../src/dialects/pg/ext/index.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { external, index, schema, sql as sqlText, t, table } from "../src/dialects/pg/index.js";
import { stampOwnership } from "../src/dialects/pg/owner.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { buildCatalog, describe } from "../src/tooling/migrate/index.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { app as archivable } from "../scripts/app-archivable.js";
import { app as startup } from "../scripts/app-startup.js";
import { app as validate } from "../scripts/app-validate.js";
import { loadSchemaApiExample } from "./schema-api-docs.js";

const apps = [
  ["startup", startup],
  ["archivable", archivable],
  ["validate", validate],
] as const;

for (const [name, app] of apps) {
  test(`${name} round-trips through JSON to the same catalog hash`, () => {
    const description = describe(app);
    expect(description.logical).toEqual({ format: 1, name: "public", namespace: "public" });
    expect(description.minPostgres).toBe(15);
    expect(description.extensions).toEqual([]);
    assertPlainJson(description);
    const catalog = buildCatalog(JSON.parse(JSON.stringify(description)));
    expect(catalogHash(catalog)).toBe(catalogHash(app.catalog));
  });
}

test("describe() reports minPostgres 18 for uuidv7()", () => {
  const app = schema({
    tables: [table("users", { id: t.id().default(sqlText`uuidv7()`), name: t.text() })],
  });
  const description = describe(app);
  expect(description.minPostgres).toBe(18);
  expect(description.extensions).toEqual([]);
  expect(description.requirements.minVersion.postgres).toBe(18);
  expect(description.requirements.extensions).toEqual([]);
  expect(description.requirements.features).toContain("type.uuidv7");
  expect(description.requirements.emulated).toEqual([]);
});

test("describe() reports a declared minPostgres floor", () => {
  const app = schema({
    minPostgres: 17,
    tables: [table("users", { id: t.id(), name: t.text() })],
  });
  const description = describe(app);
  expect(description.minPostgres).toBe(17);
  expect(description.requirements.minVersion.postgres).toBe(17);
  expect(description.requirements.features).not.toContain("type.uuidv7");
});

test("describe() lists pg_trgm from an index and the declaration", () => {
  const trgm = pgTrgm();
  const app = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), body: t.text() },
        { indexes: (c) => [index(c.body.ops(trgm.ops.gin)).using("gin")] },
      ),
    ],
    extensions: [trgm],
  });
  expect(describe(app).extensions).toEqual([
    {
      name: "pg_trgm",
      reason: "extension(pg_trgm); index docs.docs_body_idx uses pg_trgm",
    },
  ]);
});

test("describe() reports pg_trgm when a later opclass owns it", () => {
  const app = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), a: t.text(), b: t.text() },
        {
          indexes: (columns) => [
            index(
              columns.b,
              columns.a,
              sqlText`using gist ("b" text_pattern_ops, "a" gist_trgm_ops)`,
            ),
          ],
        },
      ),
    ],
  });
  expect(describe(app).extensions).toEqual([
    { name: "pg_trgm", reason: "index docs.docs_b_a_idx uses pg_trgm" },
  ]);
});

test("describe() does not require btree_gin for btree int4_ops", () => {
  const app = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), n: t.integer() },
        {
          indexes: (columns) => [index(columns.n, sqlText`using btree ("n" int4_ops)`)],
        },
      ),
    ],
  });
  expect(describe(app).extensions).toEqual([]);
});

test("describe() ignores an operator class named only inside a string", () => {
  const app = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), body: t.text() },
        {
          indexes: (columns) => [
            index(columns.body, sqlText`using btree (("body" || 'gin_trgm_ops'))`),
          ],
        },
      ),
    ],
  });
  expect(describe(app).extensions).toEqual([]);
});

test("describe() reports btree_gist for gist_int8_ops and vector for an hnsw class", () => {
  const gist = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), n: t.integer() },
        {
          indexes: (columns) => [index(columns.n, sqlText`using gist ("n" gist_int8_ops)`)],
        },
      ),
    ],
  });
  expect(describe(gist).extensions).toEqual([
    { name: "btree_gist", reason: "index docs.docs_n_idx uses btree_gist" },
  ]);
  const vector = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), embedding: t.text() },
        {
          indexes: (columns) => [
            index(columns.embedding, sqlText`using hnsw ("embedding" vector_l2_ops)`),
          ],
        },
      ),
    ],
  });
  expect(describe(vector).extensions).toEqual([
    { name: "vector", reason: "index docs.docs_embedding_idx uses vector" },
  ]);
});

test("describe() requires btree_gin for gin int4_ops", () => {
  const app = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), n: t.integer() },
        {
          indexes: (columns) => [index(columns.n, sqlText`using gin ("n" int4_ops)`)],
        },
      ),
    ],
  });
  expect(describe(app).extensions).toEqual([
    { name: "btree_gin", reason: "index docs.docs_n_idx uses btree_gin" },
  ]);
});

test("describe() detects an uppercase GIN_TRGM_OPS opclass", () => {
  const app = schema({
    tables: [
      table(
        "docs",
        { id: t.id(), body: t.text() },
        {
          indexes: (columns) => [index(columns.body, sqlText`using gin ("body" GIN_TRGM_OPS)`)],
        },
      ),
    ],
  });
  expect(describe(app).extensions).toEqual([
    { name: "pg_trgm", reason: "index docs.docs_body_idx uses pg_trgm" },
  ]);
});

test("describe(schema) keeps a declared floor and recomputes the same description", () => {
  const declared = schema({
    minPostgres: 17,
    tables: [table("users", { id: t.id(), name: t.text() })],
  });
  const first = describe(declared);
  const again = describe(declared);
  expect(first.minPostgres).toBe(17);
  expect(again).toEqual(first);

  const v7 = schema({
    tables: [table("users", { id: t.id().default(sqlText`uuidv7()`), name: t.text() })],
  });
  expect(describe(v7).minPostgres).toBe(18);
  expect(describe(v7, { minPostgres: 19 }).minPostgres).toBe(19);
  expect(describe(v7).requirements.features).toEqual(describe(v7).requirements.features);
});

test("describe() lists citext from a column and the declaration", () => {
  const app = schema({
    tables: [table("people", { email: t.citext() })],
    extensions: [extension("citext")],
  });
  expect(describe(app).extensions).toEqual([
    { name: "citext", reason: "column people.email; extension(citext)" },
  ]);
});

test("describe() lists a bare extension() declaration such as vector", () => {
  const app = schema({
    tables: [table("users", { id: t.id() })],
    extensions: [extension("vector")],
  });
  expect(describe(app).minPostgres).toBe(15);
  expect(describe(app).extensions).toEqual([{ name: "vector", reason: "extension(vector)" }]);
});

test("placement changes the catalog hash and not the logical identity", () => {
  const users = external(
    table("users", {
      id: t.uuid().primaryKey(),
      email: t.text(),
    }),
  );
  const accounts = external(
    table("accounts", {
      id: t.uuid().primaryKey(),
      name: t.text(),
    }),
  );
  const invoices = table("invoices", {
    id: t.uuid().primaryKey(),
    userId: t.uuid().references("users"),
    accountId: t.uuid().references("accounts"),
  });
  const built = schema({ tables: [users, accounts, invoices] });
  const stamped = stampOwnership(
    built.catalog,
    new Map([
      ["users", "external"],
      ["accounts", "external"],
    ]),
  );
  const placed = placeCatalog(
    stamped,
    "billing",
    new Map([
      ["users", "identity"],
      ["accounts", "directory"],
    ]),
  );
  const source = describe(built);
  expect(source.logical).toEqual({ format: 1, name: "public", namespace: "public" });
  expect(catalogHash(placed)).not.toBe(catalogHash(built.catalog));
  const stored = JSON.stringify(source);
  const catalog = buildCatalog(JSON.parse(stored));
  expect(catalogHash(catalog)).toBe(catalogHash(built.catalog));
});

test("describe() refuses a value that has no catalog", () => {
  expect(() => describe({} as never)).toThrow(/schema\(\)/);
});

test("describe() reports type.uuid for a uuid array and uuidv7() in any case", () => {
  const arrays = schema({
    tables: [table("tags", { id: t.id(), ids: t.uuid().array() })],
  });
  const listed = describe(arrays).requirements.features;
  expect(listed).toContain("type.array");
  expect(listed).toContain("type.uuid");

  const raised = schema({
    tables: [table("users", { id: t.uuid().default(sqlText`UUIDV7()`) })],
  });
  const description = describe(raised);
  expect(description.minPostgres).toBe(18);
  expect(description.requirements.features).toContain("type.uuidv7");
});

test("describe() reports tenancy.column and refuses an unsupported carried floor", () => {
  const app = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
    tables: [table("notes", { id: t.id({ supplied: true }), title: t.text() })],
  });
  const description = describe(app);
  expect(description.requirements.features).toContain("tenancy.column");
  expect(describe(app).requirements.features).toContain("tenancy.column");
  expect(catalogHash(buildCatalog(JSON.parse(JSON.stringify(description))))).toBe(
    catalogHash(app.catalog),
  );
  expect(() => describe(app, { minPostgres: 14 as never })).toThrow(/15 or later/);
  expect(describe(app, { minPostgres: 19 }).minPostgres).toBe(19);
  expect(describe(app, { minPostgres: 20 }).minPostgres).toBe(20);
  expect(describe(app, { minPostgres: 25 }).minPostgres).toBe(25);
});

test("describe refuses a catalog, a description, and stored hashes", () => {
  const app = schema({ tables: [table("users", { id: t.id(), name: t.text() })] });
  const description = describe(app);
  const fix = "Pass the value schema() returns. Load stored JSON with buildCatalog().";
  for (const value of [
    null,
    { catalog: app.catalog },
    description,
    { catalogHash: "ab", startupHash: "cd", tables: app.tables, catalog: app.catalog },
  ]) {
    let caught: unknown;
    try {
      describe(value as never);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OkmError);
    const error = caught as OkmError;
    expect(error.code).toBe("OKM1120");
    expect(error.fix?.summary).toBe(fix);
  }
  expect(catalogHash(buildCatalog(JSON.parse(JSON.stringify(description))))).toBe(
    catalogHash(app.catalog),
  );
  expect(describe(app)).toEqual(describe(app));
});

test("the handbook example round-trips", async () => {
  const example = await loadSchemaApiExample();
  expect(example.description.logical).toEqual({ format: 1, name: "public", namespace: "public" });
  expect(example.description.minPostgres).toBe(15);
  expect(catalogHash(example.catalog)).toBe(catalogHash(example.app.catalog));
});

/**
 * The description is JSON: no functions, and object keys are sorted.
 *
 * @param value - Value `describe` returned
 */
function assertPlainJson(value: unknown): void {
  const seen = new Set<object>();
  walk(value, seen);
}

/**
 * @param value - One JSON node
 * @param seen - Objects already visited
 */
function walk(value: unknown, seen: Set<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    expect(Number.isSafeInteger(value)).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, seen);
    return;
  }
  if (typeof value === "object") {
    expect(seen.has(value)).toBe(false);
    seen.add(value);
    const keys = Object.keys(value);
    expect(keys).toEqual([...keys].sort());
    for (const key of keys) walk((value as Record<string, unknown>)[key], seen);
    return;
  }
  throw new Error(`description holds a ${typeof value}`);
}
