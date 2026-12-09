/**
 * Result types for find, select, and include.
 */

import { expectTypeOf } from "expect-type";

import { t, eq, many, one, schema, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const users = table(
  "users",
  { id: t.id(), email: t.text(), name: t.text().nullable() },
  { relations: { tasks: many("tasks") } },
);

const tasks = table(
  "tasks",
  { id: t.id(), ownerId: t.uuid().references("users"), title: t.text(), position: t.integer() },
  { relations: { owner: one("users") } },
);

const app = schema({ casing: "snake", tables: [users, tasks] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  const rows = await db.users.find({
    where: { email: eq("a@b.c") },
    select: ["email", "name"] as const,
    orderBy: { email: "asc" },
    limit: 2,
    include: { tasks: { limit: 1, select: ["title"] as const } },
  });
  type Found = readonly {
    readonly email: string;
    readonly name: string | null;
    readonly tasks: readonly { readonly title: string }[];
  }[];
  expectTypeOf(rows).toMatchTypeOf<Found>();
  expectTypeOf<Found>().toMatchTypeOf(rows);

  const oneRow = await db.tasks.one({
    where: { title: "ship" },
    include: { owner: { select: ["email"] as const } },
  });
  type OneRow = {
    readonly id: string;
    readonly ownerId: string;
    readonly title: string;
    readonly position: number;
    readonly owner: { readonly email: string } | null;
  } | null;
  expectTypeOf(oneRow).toMatchTypeOf<OneRow>();
  expectTypeOf<OneRow>().toMatchTypeOf(oneRow);

  // @ts-expect-error unknown fields are not in the where type
  void db.users.find({ where: { missing: true }, limit: 1 });

  const streamed = db.users.find({ limit: 2 }).stream({ size: 10 });
  for await (const row of streamed) {
    expectTypeOf(row).toMatchTypeOf<{ readonly id: string; readonly email: string }>();
  }
  db.users.find({ limit: 1 }).stream({
    // @ts-expect-error batch is a number of rows
    batch: "10",
  });
}

void shapes;
