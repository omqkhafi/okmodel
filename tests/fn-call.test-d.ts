/**
 * `fn.slugify(col)` is a where and orderBy operand. `.as` follows the return type.
 */

import { expectTypeOf } from "expect-type";

import { fn } from "../src/dialects/pg/fn/index.js";
import { ident, schema, table, t, sql } from "../src/dialects/pg/index.js";
import type { Connected } from "../src/runtime/types.js";

const notes = table("notes", { id: t.text(), title: t.text(), n: t.integer() });
const app = schema({ tables: [notes] });
declare const db: Connected<typeof app>;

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

const textRows = db.notes.find({
  where: { title: slugify(ident("title")) },
  select: ["id", slugify(ident("title")).as("slug")] as const,
  limit: 1,
});

const numericRows = db.notes.find({
  select: ["id", double(ident("n")).as("twice")] as const,
  limit: 1,
});

expectTypeOf<keyof Awaited<typeof textRows>[number]>().toEqualTypeOf<"id" | "slug">();
expectTypeOf<Awaited<typeof textRows>[number]["slug"]>().toEqualTypeOf<string>();
expectTypeOf<Awaited<typeof numericRows>[number]["twice"]>().toEqualTypeOf<number>();
