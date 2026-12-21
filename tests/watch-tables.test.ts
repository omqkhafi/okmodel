/**
 * `statementTables` names the tables a compiled read touches. No database.
 */

import { expect, test } from "bun:test";

import { many, schema, table, t } from "../src/dialects/pg/index.js";
import { statementTables } from "../src/runtime/watch-tables.js";
import { watch } from "../src/runtime/pg/watch.js";

const comments = table("comments", {
  id: t.integer().primaryKey(),
  postId: t.integer().references("posts"),
});
const posts = table(
  "posts",
  // A column named like a table is not a read of that table.
  { id: t.integer().primaryKey(), comments: t.integer().nullable() },
  { watch: watch(), relations: { items: many("comments", "postId") } },
);
const app = schema({ casing: "snake", tables: [posts, comments] });

test("a table is read in a from, a join, or a comma list, and a column of the same name is not", () => {
  const own = 'select t."id", t."comments" from "public"."posts" t order by t."comments" asc';
  expect(statementTables(app, "posts", own)).toEqual(["posts"]);
  const joined =
    'select 1 from "public"."posts" t left join lateral (select 1 from "public"."comments" r0 where r0."post_id" = t."id") i on true';
  expect(statementTables(app, "posts", joined)).toEqual(["posts", "comments"]);
  const listed = 'select 1 from okm_pg p, "public"."comments" a where a."post_id" = p."id"';
  expect(statementTables(app, "posts", listed)).toEqual(["posts", "comments"]);
  expect(
    statementTables(app, "posts", 'select count(*) as "comments" from "public"."posts" t'),
  ).toEqual(["posts"]);
});

test("a table the schema does not list is ignored, and each table is named once", () => {
  const text =
    'select 1 from "public"."posts" t where exists (select 1 from "public"."comments" a) and exists (select 1 from "public"."comments" b) and exists (select 1 from "public"."other" c)';
  expect(statementTables(app, "posts", text)).toEqual(["posts", "comments"]);
});
