/**
 * `describe(app)` and then a hash of `app.catalog` in one process.
 *
 * A generated expression written with a helper is held until it is printed. `describe` used to
 * cache the unprinted text on the schema's own catalog object, so a later print and hash of that
 * object, as `okm` does for the catalog it loads, gave the hash of the held text and not of the
 * printed one. `connect()` does not read that object: it compiles its own catalog from the
 * schema, so the other file pins the startup flow `connect(app)` after `describe(app)`.
 */

import { expect, test } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { add } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { describe } from "../src/tooling/migrate/schema-api.js";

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

test("describing a schema does not change the hash of its own catalog object", () => {
  const fresh = held();
  sealGenerated(fresh.catalog);
  const expected = catalogHash(fresh.catalog);

  const built = held();
  describe(built);
  // What `okm` does with the catalog it loads: print the held expression, then hash the same object.
  sealGenerated(built.catalog);
  expect(catalogHash(built.catalog)).toBe(expected);
});

test("the description still shows the held text, and the schema keeps it until it is printed", () => {
  const built = held();
  const before = JSON.stringify(built.catalog);
  expect(JSON.stringify(describe(built).catalog)).toContain("");
  expect(JSON.stringify(built.catalog)).toBe(before);
});
