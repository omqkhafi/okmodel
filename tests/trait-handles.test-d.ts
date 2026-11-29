/**
 * `indexes` and `checks` handles include the columns a table's traits add (F20).
 */

import { expectTypeOf } from "expect-type";

import { index, sql, table, t } from "../src/dialects/pg/index.js";
import { archivable, timestamps } from "../src/runtime/traits/index.js";

const comments = table(
  "comments",
  { id: t.identity(), body: t.text() },
  { traits: [timestamps()], indexes: (c) => [index(c.createdAt), index(c.body, c.updatedAt)] },
);
expectTypeOf(comments.name).toEqualTypeOf<"comments">();

const posts = table(
  "posts",
  { id: t.identity(), title: t.text() },
  {
    traits: [archivable()],
    indexes: (c) => [index(c.archivedAt), index(c.title)],
    checks: { live: (c) => sql`${c.archivedAt} is null or ${c.title} <> ''` },
  },
);
expectTypeOf(posts.name).toEqualTypeOf<"posts">();

// Several traits: every field is a handle, and the table's own columns still are.
const both = table(
  "both",
  { id: t.identity(), title: t.text() },
  {
    traits: [timestamps(), archivable()],
    indexes: (c) => [index(c.createdAt, c.archivedAt, c.id)],
  },
);
expectTypeOf(both.name).toEqualTypeOf<"both">();

// A column that no trait and no table declares is still an error.
table(
  "missing",
  { id: t.identity() },
  {
    traits: [timestamps()],
    // @ts-expect-error `nope` is not a column and no trait adds it
    indexes: (c) => [index(c.nope)],
  },
);

// Trait columns are not there when the table has no such trait.
table(
  "plain",
  { id: t.identity() },
  {
    // @ts-expect-error `createdAt` needs timestamps() in this table's traits
    indexes: (c) => [index(c.createdAt)],
  },
);
