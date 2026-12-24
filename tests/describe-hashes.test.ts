/**
 * `describe(schema).catalogHash` and `.startupHash`.
 *
 * Both are the hash `connect()` and `okm migrate` compute for the same schema, with a held
 * generated expression printed, and the `catalog` field holds the printed text too.
 * Describing never prints it on the schema itself.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash, startupHash } from "../src/contracts/catalog/document.js";
import { roleObject } from "../src/contracts/catalog/privilege.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { add } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { buildCatalog, describe } from "../src/tooling/migrate/schema-api.js";

/** One table with a generated column written with a helper, which the catalog holds until it is printed. */
function held() {
  return schema({
    tables: [
      table("items", {
        id: t.integer().primaryKey(),
        a: t.integer(),
        b: t.integer(),
        total: t.integer().generated((c) => add(c.a!, c.b!)),
      }),
    ],
  });
}

function plain() {
  return schema({ tables: [table("items", { id: t.integer().primaryKey(), a: t.integer() })] });
}

test("a schema with no generated column hashes the catalog it describes", () => {
  const built = plain();
  const described = describe(built);
  expect(described.catalogHash).toBe(catalogHash(built.catalog));
  expect(described.startupHash).toBe(startupHash(built.catalog));
  expect(described.catalogHash).toBe(described.startupHash);
  expect(described.catalogHash).toMatch(/^[0-9a-f]{64}$/);
});

test("a held generated expression is described as printed, and the schema keeps the held text", () => {
  const fresh = held();
  sealGenerated(fresh.catalog);
  const expected = catalogHash(fresh.catalog);

  const built = held();
  const text = JSON.stringify(built.catalog);
  const described = describe(built);
  expect(described.catalogHash).toBe(expected);
  expect(described.startupHash).toBe(expected);
  // The schema's own catalog is as it was: still held. Stored JSON holds printed text.
  expect(JSON.stringify(built.catalog)).toBe(text);
  expect(JSON.stringify(described.catalog)).not.toContain("\ue000");
  const stored = JSON.parse(JSON.stringify(described)) as typeof described;
  expect(catalogHash(buildCatalog(stored))).toBe(expected);
});

test("describing before connecting does not change the hash connect() computes", () => {
  const fresh = held();
  sealGenerated(fresh.catalog);
  const expected = catalogHash(fresh.catalog);

  const built = held();
  describe(built);
  describe(built);
  // `connect()` prints the held expression and then hashes the same catalog object.
  sealGenerated(built.catalog);
  expect(catalogHash(built.catalog)).toBe(expected);
});

test("a schema already printed by the CLI describes the same", () => {
  const before = describe(held());
  const printed = held();
  sealGenerated(printed.catalog);
  const after = describe(printed);
  expect(after.catalogHash).toBe(before.catalogHash);
  expect(after.startupHash).toBe(before.startupHash);
});

test("describe(schema) recomputes the same hashes, and stored JSON is not a describe input", () => {
  const first = describe(held());
  const again = describe(held());
  expect(again.catalogHash).toBe(first.catalogHash);
  expect(again.startupHash).toBe(first.startupHash);
  const stored = JSON.parse(JSON.stringify(first)) as { catalogHash: string; startupHash: string };
  expect(stored.catalogHash).toBe(first.catalogHash);
  expect(() => describe(stored as never)).toThrow(/stored hashes/);
});

test("the schema changes the hashes, and a column does not hide behind an equal count", () => {
  const one = describe(plain());
  const two = describe(
    schema({
      tables: [table("items", { id: t.integer().primaryKey(), a: t.integer().nullable() })],
    }),
  );
  expect(two.catalogHash).not.toBe(one.catalogHash);
  expect(two.startupHash).not.toBe(one.startupHash);
});

test("a catalog with a role has a startup hash that leaves it out", () => {
  const built = plain();
  const withRole = catalog([
    ...built.catalog.objects,
    roleObject({
      name: "app",
      login: true,
      inherit: true,
      owner: "managed",
      provenance: { origin: "file", name: "roles" },
    }),
  ]);
  expect(startupHash(withRole)).toBe(describe(built).catalogHash);
  expect(catalogHash(withRole)).not.toBe(startupHash(withRole));
});
