/**
 * What a client reads when a write is refused for its value or its key.
 *
 * Real Postgres. A rejected codec value names the column and what was passed, and a unique index
 * on one expression answers `fields` with the column the expression reads.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { buildIndex } from "../src/dialects/pg/table.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

const items = table("items", {
  id: t.integer().primaryKey(),
  price: t.numeric(),
  at: t.timestamptz().nullable(),
  secret: t.numeric().sensitive().nullable(),
});

const people = table(
  "people",
  { id: t.integer().primaryKey(), email: t.text(), first: t.text().nullable() },
  {
    indexes: () => [buildIndex({ columns: [], expression: "lower(email)", isUnique: true })],
  },
);

const app = schema({ tables: [items, people] });

async function refused(run: () => PromiseLike<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the write to be refused");
}

async function withApp(
  run: (db: ReturnType<typeof connect<typeof app>>) => Promise<void>,
): Promise<void> {
  await withPostgresSchema(async (admin, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
    const db = connect(primaryUrl(), { schema: app, max: 1, searchPath: name });
    try {
      await db.connected;
      await run(db);
    } finally {
      await db.close();
    }
  });
}

postgresTest(
  gate,
  "a JS number on a numeric column names the column, the string it takes, and what was passed",
  async () => {
    await withApp(async (db) => {
      const error = await refused(() => db.items.insert({ id: 1, price: 12.5 as never }));
      expect(error.code).toBe("OKM1210");
      expect(error.message).toBe(
        'Field price is numeric and takes a decimal string such as "12.50", not the number 12.5.',
      );
      const flipped = await refused(() => db.items.insert({ id: 2, price: "twelve" }));
      expect(flipped.message).toContain("Field price");
      expect(flipped.message).toContain('the string "twelve"');
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a timestamptz without an offset names the column and says the offset is missing",
  async () => {
    await withApp(async (db) => {
      const error = await refused(() =>
        db.items.insert({ id: 3, price: "1", at: "2020-01-01T00:00:00" }),
      );
      expect(error.code).toBe("OKM1210");
      expect(error.message).toBe(
        'Field at is a timestamptz and "2020-01-01T00:00:00" has no UTC offset. Add Z or an offset such as +03:00, for example 2020-01-01T00:00:00Z.',
      );
      const garbage = await refused(() => db.items.insert({ id: 4, price: "1", at: "not a time" }));
      expect(garbage.message).toContain("ISO-8601");
      expect(garbage.message).not.toContain("no UTC offset");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a sensitive column keeps the value out of the message",
  async () => {
    await withApp(async (db) => {
      const error = await refused(() =>
        db.items.insert({ id: 5, price: "1", secret: 4242.5 as never }),
      );
      expect(error.code).toBe("OKM1210");
      expect(error.message).not.toContain("4242");
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a unique index on one expression keys fields by the column and keeps the expression in the reason",
  async () => {
    await withApp(async (db) => {
      await db.people.insert({ id: 1, email: "A@x.com" });
      const error = await refused(() => db.people.insert({ id: 2, email: "a@x.com" }));
      expect(error.code).toBe("unique");
      expect(error.columns).toEqual(["email"]);
      expect(error.toHttp()).toEqual({
        status: 409,
        body: {
          code: "unique",
          reason: "Unique violation on people.lower(email) (people_expr_idx)",
          fields: { email: "people_expr_idx" },
        },
      });
    });
  },
  60_000,
);
