/**
 * A hidden column is off the default row and a `select` key that returns it.
 *
 * A generated `tsvector` is `hidden({ filterable: true })` without being asked, so it is also a
 * `where` key. A table with no hidden column keeps the row it had.
 */

import { expectTypeOf } from "expect-type";

import { t, matches, schema, sql, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const posts = table("posts", {
  id: t.id(),
  title: t.text(),
  secret: t.text().hidden(),
  note: t.text().nullable().hidden(),
  search: t.tsvector().generated((c) => sql`to_tsvector('english', ${c.title!})`),
  seen: t
    .tsvector()
    .hidden()
    .generated((c) => sql`to_tsvector('simple', ${c.title!})`),
  plain: t.tsvector().nullable(),
});
const plainTable = table("plain", { id: t.id(), title: t.text() });
const app = schema({ tables: [posts, plainTable] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });

  // No `search` column in the rows.
  const rows = await db.posts.find({ limit: 1 });
  expectTypeOf<keyof (typeof rows)[number]>().toEqualTypeOf<"id" | "title" | "plain">();

  // Typed: the select includes it.
  const withIt = await db.posts.find({ select: ["id", "search"], limit: 1 });
  expectTypeOf<(typeof withIt)[number]>().toEqualTypeOf<{
    readonly id: string;
    readonly search: string;
  }>();
  const hidden = await db.posts.one({ select: ["note", "secret"] });
  expectTypeOf(hidden).toEqualTypeOf<{
    readonly note: string | null;
    readonly secret: string;
  } | null>();

  // Still filterable.
  await db.posts.find({ where: { search: matches("fast orm") }, limit: 1 });
  // A generated vector that was hidden first keeps the choice made: no `where` key.
  await db.posts.find({
    // @ts-expect-error `.hidden()` before `.generated()` is not filterable
    where: { seen: matches("fast orm") },
    limit: 1,
  });
  await db.posts.find({ select: ["seen"], limit: 1 });

  // A table with no hidden column is unchanged.
  const plain = await db.plain.find({ select: ["title"], limit: 1 });
  expectTypeOf<(typeof plain)[number]>().toEqualTypeOf<{ readonly title: string }>();
  await db.plain.find({
    select: [
      // @ts-expect-error a name that is no column is refused
      "search",
    ],
    limit: 1,
  });
}

void shapes;
