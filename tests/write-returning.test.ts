/**
 * `update` and `delete` take `returning` the same way.
 *
 * Without it the result is `{ count }`. `returning: true` returns every written row, and a list of
 * field names returns those fields.
 */

import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";

const notes = table("notes", {
  id: t.text().primaryKey(),
  title: t.text(),
  rank: t.text().guarded(),
});

const app = schema({ tables: [notes] });

/** A database with two notes, `a` and `b`, and the client on it. */
async function withNotes(
  body: (db: Awaited<ReturnType<typeof connectPglite<typeof app>>>) => Promise<void>,
): Promise<void> {
  const pool = await openPglite();
  try {
    await pool.execute(
      "create table notes (id text primary key, title text not null, rank text not null default '0')",
    );
    const db = await connectPglite(pool, { schema: app });
    try {
      await db.connected;
      await db.notes.insert([
        { id: "a", title: "one" },
        { id: "b", title: "two" },
      ]);
      await body(db);
    } finally {
      await db.close();
    }
  } finally {
    await pool.close();
  }
}

test("update returning: true with allow returns rows", async () => {
  await withNotes(async (db) => {
    const rows = await db.notes.update(
      { where: { id: "a" }, set: { rank: "1" } },
      { allow: ["rank"], returning: true },
    );
    expect(rows).toEqual([{ id: "a", title: "one", rank: "1" }]);
  });
});

test("delete without returning returns the count and removes the row", async () => {
  await withNotes(async (db) => {
    expect(await db.notes.delete({ where: { id: "a" } })).toEqual({ count: 1 });
    expect(await db.notes.one({ where: { id: "a" } })).toBeNull();
  });
});

test("delete with returning: true returns every column of the deleted rows", async () => {
  await withNotes(async (db) => {
    const rows = await db.notes.delete({ where: { id: "a" } }, { returning: true });
    expect(rows).toEqual([{ id: "a", title: "one", rank: "0" }]);
    expect(await db.notes.one({ where: { id: "a" } })).toBeNull();
    expect(await db.notes.one({ where: { id: "b" } })).not.toBeNull();
  });
});

test("delete with returning: [id, title] returns those fields of the deleted rows", async () => {
  await withNotes(async (db) => {
    const rows = await db.notes.delete({ where: { id: "b" } }, { returning: ["id", "title"] });
    expect(rows).toEqual([{ id: "b", title: "two" }]);
    expect(await db.notes.one({ where: { id: "b" } })).toBeNull();
  });
});
