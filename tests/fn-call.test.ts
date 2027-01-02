/**
 * A typed function call is a `sql` fragment.
 *
 * Rows on real Postgres are `builder-fn-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { fragment, ident, schema, table, t, sql } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const notes = table("notes", { id: t.text(), title: t.text(), n: t.integer() });
const app = schema({ tables: [notes] });

const slugify = fn("slugify", {
  arguments: [{ name: "title", type: t.text() }],
  returns: t.text(),
  language: "sql",
  body: sql`select lower(title)`,
});

const double = fn("double_n", {
  arguments: [{ name: "n", type: t.integer() }],
  returns: t.integer(),
  language: "sql",
  body: sql`select n * 2`,
});

const pool = {
  capabilities: {
    transactions: "interactive",
    stream: false,
    listen: false,
    cancel: false,
  },
  execute: () => Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

type Statement = { readonly text: string; readonly params: readonly (string | null)[] };

async function planned(query: { sql: () => Statement | Promise<Statement> }): Promise<Statement> {
  return await Promise.resolve(query.sql());
}

test("a call is the predicate, and a nested call is a parameter comparison", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const where = await planned(
    db.notes.find({ where: { title: slugify(ident("title")) }, limit: 1 }),
  );
  expect(where.text).toContain('("public"."slugify"(t."title"))');
  const compared = await planned(
    db.notes.find({
      where: { title: fragment`${slugify(ident("title"))} = ${"hello"}` },
      limit: 1,
    }),
  );
  expect(compared.text).toContain('("public"."slugify"(t."title")) = $1');
  expect(compared.params).toEqual(["hello", "1"]);
  expect(compared.text.includes("hello")).toBe(false);
});

test("select names a text or numeric result", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const textSelect = await planned(
    db.notes.find({ select: ["id", slugify(ident("title")).as("slug")], limit: 1 }),
  );
  expect(textSelect.text).toContain('("public"."slugify"(t."title"))::text');
  const numeric = await planned(
    db.notes.find({ select: ["id", double(ident("n")).as("twice")], limit: 1 }),
  );
  expect(numeric.text).toContain('("public"."double_n"(t."n"))::text');
});

test("the wrong number of arguments is OKM1120", () => {
  const call = slugify as unknown as () => unknown;
  expect(() => call()).toThrow(OkmError);
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1120");
  }
});

// A reserved word is a function name, as it is a column name: the call quotes it.
test("a function and its argument may be named with a reserved word", async () => {
  const user = fn("user", {
    arguments: [{ name: "from", type: t.text() }],
    returns: t.text(),
    language: "sql",
    body: sql`select lower("user"."from")`,
  });
  const db = connect(pool, { schema: schema({ tables: [notes], functions: [user] }) });
  await db.connected;
  const where = await planned(db.notes.find({ where: { title: user(ident("title")) }, limit: 1 }));
  expect(where.text).toContain('("public"."user"(t."title"))');
});
