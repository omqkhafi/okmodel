/**
 * An identity column that is the single-column primary key keeps its catalog hash.
 *
 * The hashes below were taken from the catalog before the rule changed that lets a `primaryKey` list
 * hold an identity column. A table with `id: t.identity()` and nothing else about its key, and the
 * same table with the list `primaryKey: ["id"]`, are one catalog.
 */

import { expect, test } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import { schema, t, table } from "../src/dialects/pg/index.js";

test("t.identity() as the single key has the catalog hash it had before", () => {
  const app = schema({ tables: [table("things", { id: t.identity(), name: t.text() })] });
  expect(catalogHash(app.catalog)).toBe(
    "8026c8e7369a545649c7a5282310c6f45f8f5387c7750f7e8285f575879eddc2",
  );
});

test("t.integerIdentity() by default as the single key has the catalog hash it had before", () => {
  const app = schema({
    tables: [
      table("things", { id: t.integerIdentity({ generated: "byDefault" }), name: t.text() }),
    ],
  });
  expect(catalogHash(app.catalog)).toBe(
    "144943d96f429272e9d362df27d8f632a738e74c7d1b9e8f96978279eb78affa",
  );
});

test("an identity column listed alone in primaryKey is the same catalog as the bare identity column", () => {
  const bare = schema({ tables: [table("things", { id: t.identity(), name: t.text() })] });
  const listed = schema({
    tables: [table("things", { id: t.identity(), name: t.text() }, { primaryKey: ["id"] })],
  });
  expect(catalogHash(listed.catalog)).toBe(catalogHash(bare.catalog));
});
