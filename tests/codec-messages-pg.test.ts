/**
 * What a client reads when a write is refused for its value or its key.
 *
 * Real Postgres. A rejected codec value names the column and what was passed, and a unique index
 * on one expression answers `fields` with the column the expression reads.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { index, schema, t, table, sql } from "../src/dialects/pg/index.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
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

const keyed = table("keyed", { id: t.uuid().primaryKey(), note: t.text().nullable() });
const keyedApp = schema({ tables: [keyed] });

const people = table(
  "people",
  { id: t.integer().primaryKey(), email: t.text(), first: t.text().nullable() },
  {
    indexes: (columns) => [index(sql`lower(${columns.email})`).unique()],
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

const LOOKALIKE = "SECRET-TOKEN-abc123";

postgresTest(
  gate,
  "a text column declared t.uuid() that holds a non-uuid names the column and never shows the value",
  async () => {
    await withPostgresSchema(async (admin, name) => {
      await admin.unsafe(`create table "${name}"."keyed" (id text primary key, note text)`);
      await admin.unsafe(`insert into "${name}"."keyed" (id) values ('${LOOKALIKE}')`);
      const db = connect(primaryUrl(), { schema: keyedApp, max: 1, searchPath: name });
      try {
        await db.connected;
        const error = await refused(() => db.keyed.find({ limit: 10 }));
        expect(error.code).toBe("OKM1210");
        expect(error.message).toContain("Column keyed.id");
        expect(error.message).not.toContain(LOOKALIKE);
        expect(error.table).toBe("keyed");
        expect(error.columns).toEqual(["id"]);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a number for a uuid column in where and in insert is OKM1210 naming the field",
  async () => {
    await withPostgresSchema(async (admin, name) => {
      for (const statement of renderCatalog(keyedApp.catalog, name)) await admin.unsafe(statement);
      const db = connect(primaryUrl(), { schema: keyedApp, max: 1, searchPath: name });
      try {
        await db.connected;
        const inWhere = await refused(() => db.keyed.find({ where: { id: 1 as never }, limit: 1 }));
        expect(inWhere.code).toBe("OKM1210");
        expect(inWhere.message).toContain("Field keyed.id");
        expect(inWhere.message).toContain("the number 1");
        const inInsert = await refused(() => db.keyed.insert({ id: 7 as never }));
        expect(inInsert.code).toBe("OKM1210");
        expect(inInsert.message).toContain("Field keyed.id");
        expect(inInsert.message).toContain("the number 7");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
