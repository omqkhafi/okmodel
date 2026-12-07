/**
 * A rule declared on a field is not dead.
 *
 * Before 0.12 a rule on a field did nothing unless the table or the schema also
 * said `validation: true`. A table with a `v.min(...)` on a field and no
 * option sent a bad body to the database. These tests write the rule and
 * nothing else, and expect the write to be refused before it reaches the pool.
 * They use only what 0.11 had, so they ran against `main` first and failed.
 *
 * No database. The pool is a stub that is never reached when a rule refuses.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/index.js";
import { schema, table, text, uuid } from "../src/dialects/pg/index.js";
import { createClient } from "../src/runtime/client.js";
import { v } from "../src/runtime/validate/index.js";

const ID = "11111111-1111-4111-8111-111111111111";

/** A client over a pool that is never used. */
function client(built: Parameters<typeof createClient>[0]) {
  const db = createClient(built, {} as DriverPool, { ownsPool: false });
  void db.connected.catch(() => undefined);
  return db as unknown as {
    notes: {
      insert(data: unknown): PromiseLike<unknown>;
      update(input: unknown): PromiseLike<unknown>;
    };
    others: { insert(data: unknown): PromiseLike<unknown> };
  };
}

async function outcome(value: PromiseLike<unknown>): Promise<string> {
  try {
    await value;
    return "resolved";
  } catch (error) {
    return error instanceof OkmError ? error.code : "other";
  }
}

const notes = table("notes", {
  id: uuid().primaryKey(),
  title: text().validate([v.min(3, "title_short")]),
});

test("a rule on a field refuses an insert with no option anywhere", async () => {
  const db = client(schema({ tables: [notes] }));
  expect(await outcome(db.notes.insert({ id: ID, title: "no" }))).toBe("OKM1200");
});

test("a rule on a field refuses an update with no option anywhere", async () => {
  const db = client(schema({ tables: [notes] }));
  expect(await outcome(db.notes.update({ where: { id: ID }, set: { title: "no" } }))).toBe(
    "OKM1200",
  );
});

test("a rule on a field refuses a list insert, and names the row", async () => {
  const db = client(schema({ tables: [notes] }));
  const insert = db.notes.insert([
    { id: ID, title: "fine" },
    { id: ID, title: "no" },
  ]);
  let error: unknown;
  try {
    await insert;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(OkmError);
  expect((error as OkmError).code).toBe("OKM1200");
  expect((error as OkmError).issues?.[0]?.path[0]).toBe(1);
});

test("a rule on one table is not switched off by another table that has none", async () => {
  const others = table("others", { id: uuid().primaryKey(), title: text() });
  const db = client(schema({ tables: [notes, others] }));
  expect(await outcome(db.notes.insert({ id: ID, title: "no" }))).toBe("OKM1200");
  // The table with no rule reaches the (stub) pool: the write is not validated.
  expect(await outcome(db.others.insert({ id: ID, title: "no" }))).not.toBe("OKM1200");
});
