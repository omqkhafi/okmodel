/**
 * The startup app with `manyThrough`, `page` and `aggregate` in use.
 *
 * Reported beside the featureless fixture. Not a gate. The relation carries its
 * emitter, so it is in this bundle; the `page` and `aggregate` planners stay lazy
 * chunks because the calls sit in a function that is not run at import.
 */

import { OkmError } from "../src/contracts/index.js";
import { t, eq, has, manyThrough, schema, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const users = table("users", {
  id: t.id(),
  email: t.text(),
  name: t.text(),
  active: t.boolean(),
});

const orgs = table("orgs", {
  id: t.id(),
  name: t.text(),
  seats: t.integer(),
});

const tasks = table(
  "tasks",
  {
    id: t.id(),
    ownerId: t.uuid().references("users"),
    orgId: t.uuid().references("orgs"),
    title: t.text(),
    due: t.timestamptz().nullable(),
    status: t.text(),
  },
  { relations: { tags: manyThrough("tags", { through: "task_tags" }) } },
);

const notes = table("notes", {
  id: t.id(),
  taskId: t.uuid().references("tasks"),
  body: t.text(),
});

const tags = table("tags", {
  id: t.id(),
  label: t.text(),
});

const taskTags = table("task_tags", {
  taskId: t.uuid().references("tasks"),
  tagId: t.uuid().references("tags"),
});

const invoices = table("invoices", {
  id: t.id(),
  orgId: t.uuid().references("orgs"),
  total: t.numeric(12, 2),
  paid: t.boolean(),
});

const events = table("events", {
  id: t.id(),
  at: t.timestamptz(),
  payload: t.jsonb(),
});

const files = table("files", {
  id: t.id(),
  ownerId: t.uuid().references("users"),
  bytes: t.integer(),
  name: t.text(),
});

const sessions = table("sessions", {
  id: t.id(),
  userId: t.uuid().references("users"),
  seen: t.timestamptz(),
});

/** Schema built when this module is imported. */
export const app = schema({
  tables: [users, orgs, tasks, notes, tags, taskTags, invoices, events, files, sessions],
});

/** Keeps the contracts entry in the bundle. Tree-shaking drops the unused exports. */
export const startupError = OkmError;

/**
 * A page, an aggregate, and a `manyThrough` include and filter. Not called at import.
 *
 * @param url - Postgres connection string
 * @returns The three calls
 */
export function readRelations(url: string) {
  const db = connect(url, { schema: app });
  return [
    db.tasks.page({ orderBy: { title: "asc" }, limit: 20 }),
    db.tasks.aggregate({ groupBy: ["status"], count: true, limit: 10 }),
    db.tasks.find({
      where: { tags: has({ label: "urgent" }) },
      include: { tags: { limit: 5 } },
      limit: 10,
    }),
  ] as const;
}

/**
 * One read through `connect`. Not called at import, so startup does not open a pool.
 *
 * @param url - Postgres connection string
 * @returns The first matching user
 */
export function readUser(url: string) {
  const db = connect(url, { schema: app });
  return db.users.find({ where: { email: eq("a@b.c") }, limit: 1 });
}
