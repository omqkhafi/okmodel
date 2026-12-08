/**
 * Insert, update, and delete result types.
 */

import { expectTypeOf } from "expect-type";

import { id, inc, integer, schema, table, text, uuid } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const users = table("users", {
  id: id(),
  email: text().unique(),
  name: text().nullable(),
  role: text().guarded(),
});

const tasks = table("tasks", {
  id: id(),
  ownerId: uuid(),
  title: text(),
  position: integer(),
});

const app = schema({ casing: "snake", tables: [users, tasks] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  const row = await db.users.insert({ email: "a@b.c", name: "Ada" });
  expectTypeOf(row).toMatchTypeOf<{
    readonly id: string;
    readonly email: string;
    readonly name: string | null;
  }>();

  const rows = await db.users.insert([{ email: "b@b.c", name: null }]);
  expectTypeOf(rows).toMatchTypeOf<readonly { readonly email: string }[]>();

  // Rows in one list may omit different optional keys, or pass `undefined`.
  void db.users.insert([
    { email: "a@b.c" },
    { email: "b@b.c", name: "Bo" },
    { email: "c@b.c", name: undefined },
  ]);
  // @ts-expect-error a required key is still needed on every row
  void db.users.insert([{ email: "a@b.c" }, { name: "Bo" }]);

  const updated = await db.tasks.update({ where: { title: "ship" }, set: { position: inc(1) } });
  expectTypeOf(updated).toEqualTypeOf<{ readonly count: number }>();

  const removed = await db.tasks.delete({ where: { title: "ship" } });
  expectTypeOf(removed).toEqualTypeOf<{ readonly count: number }>();

  const page = await db.tasks.delete({ where: { title: "ship" }, limit: 10 });
  expectTypeOf(page).toEqualTypeOf<{ readonly count: number }>();

  const counted = await db.users.insert({ email: "z@b.c", name: "Ada" }, { returning: false });
  expectTypeOf(counted).toEqualTypeOf<{ readonly count: number }>();
  expectTypeOf(row).not.toEqualTypeOf<{ readonly count: number }>();

  const countedList = await db.users.insert([{ email: "y@b.c" }], { returning: false });
  expectTypeOf(countedList).toEqualTypeOf<{ readonly count: number }>();
  expectTypeOf(rows).not.toEqualTypeOf<{ readonly count: number }>();

  const bumped = await db.tasks.insert(
    { ownerId: "o", title: "a", position: 1 },
    { onConflict: { on: "id", update: { position: inc(1) } } },
  );
  expectTypeOf(bumped).toEqualTypeOf<{
    readonly id: string;
    readonly ownerId: string;
    readonly title: string;
    readonly position: number;
  }>();

  // @ts-expect-error an insert that does not return rows has no rows field
  void counted.rows;

  // @ts-expect-error delete takes no orderBy; limit is any N matching rows
  void db.tasks.delete({ where: { title: "ship" }, orderBy: { position: "asc" } });

  // @ts-expect-error role is guarded and is not an insert field
  void db.users.insert({ email: "a@b.c", role: "admin" });

  // @ts-expect-error update needs a known column
  void db.tasks.update({ where: { title: "ship" }, set: { missing: 1 } });
}

void shapes;
