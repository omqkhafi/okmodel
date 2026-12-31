/**
 * `describe(schema).catalogHash` and `.startupHash`.
 *
 * Both are the hash `connect()` and `okm migrate` compute for the same schema, with a held
 * generated expression printed, and the `catalog` field holds the printed text too.
 * Describing never prints it on the schema itself. A table that sets `namespace` is described
 * in that schema, and a schema with none keeps the hashes it had.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash, startupHash } from "../src/contracts/catalog/document.js";
import { roleObject } from "../src/contracts/catalog/privilege.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { add } from "../src/dialects/pg/expr/index.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { declaredPlacement, placeCatalog } from "../src/dialects/pg/place-catalog.js";
import "../src/dialects/pg/policy.js";
import { sequence } from "../src/dialects/pg/seq/index.js";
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
  expect(JSON.stringify(described.catalog)).not.toContain("\ue001");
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

/** `posts` references `users`, which has one of everything a table can own. */
function shop(home?: string) {
  const users = table(
    "users",
    {
      id: t.integer().primaryKey(),
      number: sequence("user_no", { start: 10 }).column(),
      a: t.integer(),
      total: t.integer().generated((c) => add(c.a!, c.id!)),
      mood: t.enum("mood", ["ok", "bad"]),
    },
    {
      ...(home === undefined ? {} : { namespace: home }),
      indexes: (c) => [index(c.a)],
      checks: { a_pos: (c) => sql`${c.a} > 0` },
      policies: () => ({ own: { using: true } }),
    },
  );
  const posts = table("posts", {
    id: t.integer().primaryKey(),
    userId: t.integer().references("users"),
  });
  return schema({ tables: [users, posts] });
}

/** The schema of every reference to `name`, as `path: schema`, wherever it is in the document. */
function homesOf(node: unknown, name: string, path = ""): string[] {
  if (typeof node !== "object" || node === null) return [];
  const record = node as Record<string, unknown>;
  const space = record.namespace as { readonly name?: string } | undefined;
  const own = record.name === name && space !== undefined ? [`${path}: ${space.name}`] : [];
  return [
    ...own,
    ...Object.entries(record).flatMap(([key, value]) => homesOf(value, name, `${path}/${key}`)),
  ];
}

test("a table that sets a namespace is described there, and so is every reference to it", () => {
  const { catalog: described, logical } = describe(shop("shop"));
  const kinds = new Set<string>();
  for (const object of described.objects) {
    const found = homesOf(object, "users");
    for (const home of found) expect(home).toEndWith(": shop");
    if (found.length > 0) kinds.add(object.kind);
  }
  expect([...kinds].sort()).toEqual(["column", "constraint", "index", "policy", "table"]);
  const key = described.objects.find(
    (object) =>
      object.kind === "constraint" && object.definition.references?.parent.name === "users",
  );
  if (key?.kind !== "constraint") throw new Error("no foreign key to users");
  expect(key.identity.parent).toMatchObject({ name: "posts", namespace: { name: "public" } });
  expect(key.definition.references?.parent.namespace).toEqual({ form: "static", name: "shop" });
  // The sequence of one column is in its table's schema, and the default names it there.
  expect(new Set(homesOf(described.objects, "user_no").map((at) => at.split(": ")[1]))).toEqual(
    new Set(["shop"]),
  );
  expect(JSON.stringify(described)).toContain("nextval('shop.user_no'::regclass)");
  // What declares no namespace stays: the other table, and the enum.
  for (const name of ["posts", "mood"]) {
    const found = homesOf(described.objects, name);
    expect(found.length).toBeGreaterThan(0);
    for (const home of found) expect(home).toEndWith(": public");
  }
  expect(logical).toEqual({ format: 1, name: "public", namespace: "public" });
});

/** The catalog as `okm generate` makes it: printed when the schema loads, then placed. */
function generated(built: ReturnType<typeof schema>): Catalog {
  sealGenerated(built.catalog);
  const { functions, tables } = declaredPlacement(built);
  return placeCatalog(built.catalog, "public", new Map(), functions, tables);
}

test("a schema with a namespace has the hash okm generate computes, and buildCatalog keeps it", () => {
  const expected = generated(shop("shop"));
  const built = shop("shop");
  const raw = JSON.stringify(built.catalog);
  const described = describe(built);
  expect(described.catalogHash).toBe(catalogHash(expected));
  expect(described.startupHash).toBe(startupHash(expected));
  const stored = JSON.parse(JSON.stringify(described)) as typeof described;
  expect(catalogHash(buildCatalog(stored))).toBe(described.catalogHash);
  // Describing leaves the schema as it was, so what okm computes next does not move.
  expect(JSON.stringify(built.catalog)).toBe(raw);
  expect(catalogHash(generated(built))).toBe(described.catalogHash);
});

test("a function that names its namespace stays there when a table sets one", () => {
  const up = fn("up", {
    namespace: "tools",
    returns: t.integer(),
    language: "sql",
    body: sql`select 1`,
  });
  const make = () =>
    schema({
      functions: [up],
      tables: [table("users", { id: t.integer().primaryKey() }, { namespace: "shop" })],
    });
  const described = describe(make());
  expect(homesOf(described.catalog.objects, "up")).toEqual([
    expect.stringMatching(/\/identity: tools$/),
  ]);
  expect(described.catalogHash).toBe(catalogHash(generated(make())));
});

test("a schema with no namespace keeps its two hashes", () => {
  // Written down from main before describe() placed the catalog (0.12.4).
  const hash = "df757aa1c381934aa3200ca178d182cc7ef6e71eeaa4a2449572f2dfd0408cd9";
  const described = describe(shop());
  expect(described.catalogHash).toBe(hash);
  expect(described.startupHash).toBe(hash);
});
