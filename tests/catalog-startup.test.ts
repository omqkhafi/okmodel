/**
 * The catalog compiler runs on the first `.catalog` read, including after a query.
 *
 * `schema()` keeps descriptors. A featureless import does not load the compiler.
 * The startup-graph check for that lives in `scripts/size.ts`.
 */

import { expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { serializeCatalog } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { everyOption } from "./catalog-every-option.js";

test("the first catalog read after the query model matches an immediate read", () => {
  const late = everyOption();
  expect((late.model.bookings?.columns.length ?? 0) > 0).toBe(true);
  const early = everyOption();
  const earlyText = serializeCatalog(early.catalog);
  const lateText = serializeCatalog(late.catalog);
  expect(lateText).toBe(earlyText);
  expect(lateText).toContain("foreignKey");
  expect(lateText).toContain("exclusion");
  expect(lateText).toContain("fillfactor");
  expect(lateText).toContain("stay_address");
  expect(lateText).toContain("generated");
  expect(late.catalog.objects.some((object) => object.kind === "policy")).toBe(true);
  expect(late.catalog.objects.some((object) => object.kind === "sequence")).toBe(true);
});

test("an exclusion with no element is refused while schema() runs", () => {
  expect(() =>
    schema({
      tables: [
        table(
          "slots",
          { id: t.integer().primaryKey() },
          { exclusions: () => ({ empty: { on: [] } }) },
        ),
      ],
    }),
  ).toThrow(OkmError);
});

test("a query can run before the first catalog read", async () => {
  const early = schema({
    tables: [table("notes", { id: t.integer().primaryKey(), body: t.text() })],
  });
  const late = schema({
    tables: [table("notes", { id: t.integer().primaryKey(), body: t.text() })],
  });
  const pool = await open();
  try {
    for (const statement of renderCatalog(early.catalog, "public")) {
      await pool.execute(statement);
    }
    await pool.execute("insert into notes (id, body) values (1, 'hi')");
    const db = await connect(pool, { schema: late });
    try {
      const rows = await db.notes.find({ where: { id: 1 }, limit: 10 });
      expect(rows).toEqual([{ id: 1, body: "hi" }]);
      expect(serializeCatalog(late.catalog)).toBe(serializeCatalog(early.catalog));
    } finally {
      await db.close();
    }
  } finally {
    await pool.close();
  }
});
