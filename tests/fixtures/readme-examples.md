---
okmVersion: "0.10.0"
since: "0.9"
dialects: [postgres]
codes: [OKM1811]
---
# README samples

Each feature from the README. The code is the same API the tests use.

## Identity

`identity.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

// The insert leaves id out. The row comes back with it as a string.
const authors = table("authors", { id: t.identity(), name: t.text() });
export const app = schema({ tables: [authors] });
```

## Number

`number.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

// Same identity key. The id comes back as a number.
const counts = table("counts", { id: t.identity({ as: "number" }), name: t.text() });
export const app = schema({ tables: [counts] });
```

## Generated in the app

`generated.ts`:

```ts
import { uuidv4 } from "okmodel/ids";
import { schema, table, t } from "okmodel/pg";

// The client fills id when the insert omits it. The database stores no default.
const sessions = table("sessions", { id: t.text().primaryKey().default(uuidv4) });
export const app = schema({ tables: [sessions] });
```

## Slug

`slug.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

// The insert supplies slug. An update cannot change it.
const slugs = table("slugs", { slug: t.text().primaryKey() });
export const app = schema({ tables: [slugs] });
```

## Two columns

`members.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

// Both columns together are the key. The insert supplies both.
const members = table(
  "members",
  { userId: t.integer(), orgId: t.integer() },
  { primaryKey: ["userId", "orgId"] },
);
export const app = schema({ tables: [members] });
```

## Columns

`columns.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

const tasks = table("tasks", {
  id: t.identity(),
  status: t.varchar(20).picklist(["draft", "active", "done"]),
  color: t.enum("color", ["red", "blue"]),
});
export const app = schema({ tables: [tasks] });
```

## Hidden

`hidden.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

const users = table("users", {
  id: t.identity(),
  email: t.text(),
  passwordHash: t.text().hidden(),
});
export const app = schema({ tables: [users] });
```

## Guarded

`guarded.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/postgresjs";

const users = table("users", { id: t.identity(), email: t.text(), role: t.text().guarded() });
const app = schema({ tables: [users] });

export async function grant(url: string): Promise<void> {
  await using db = connect(url, { schema: app });
  await db.users.insert({ email: "a@b.c", role: "admin" }, { allow: ["role"] });
}
```

## Sensitive

`sensitive.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

const sessions = table("sessions", {
  id: t.identity(),
  token: t.text().sensitive(),
});
export const app = schema({ tables: [sessions] });
```

## Relations

`relations.ts`:

```ts
import { many, one, schema, table, t } from "okmodel/pg";

const authors = table(
  "authors",
  { id: t.identity() },
  { relations: { notes: many("notes", "authorId") } },
);
const notes = table(
  "notes",
  { id: t.identity(), authorId: t.bigint().references("authors") },
  { relations: { author: one("authors", "authorId") } },
);
export const app = schema({ tables: [authors, notes] });
```

## Operators

`operators.ts`:

```ts
import { arr, contains, eq, ilike, inc, json, overlaps, schema, table, t } from "okmodel/pg";

const docs = table("docs", {
  id: t.identity(),
  title: t.text(),
  n: t.integer(),
  tags: t.text().array(),
  meta: t.jsonb<{ readonly published: boolean }>(),
});
export const app = schema({ tables: [docs] });
export const where = {
  title: ilike("%hip%"),
  n: eq(1),
  meta: contains({ published: true }),
  tags: overlaps(["news"]),
};
export const set = { n: inc(1), meta: json.set(["published"], true), tags: arr.append("news") };
```

## Page and aggregate

`page.ts`:

```ts
import { bucket, schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/postgresjs";

const notes = table("notes", {
  id: t.identity(),
  title: t.text(),
  createdAt: t.timestamptz().nullable(),
});
const app = schema({ tables: [notes] });

export async function report(url: string): Promise<void> {
  await using db = connect(url, { schema: app });
  // next is the cursor for the following page. Pass it back as after.
  const page = await db.notes.page({ orderBy: { title: "asc" }, limit: 20 });
  // day is "YYYY-MM-DD" text in the default iso mode. A NULL createdAt is one group, and day is null.
  const days = await db.notes.aggregate({
    groupBy: [bucket("createdAt", "day", { timeZone: "Asia/Riyadh", as: "day" })],
    count: true,
    orderBy: { day: "desc" },
    limit: 10,
  });
  void page.next;
  void days;
}
```

## Request filters

`filters.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

const users = table("users", { id: t.identity(), email: t.text() });
export const app = schema({ tables: [users] });
export const userFilters = users.filters({ allow: { email: ["eq"] }, sort: ["email"] });
```

## Presets

`presets.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

const tasks = table(
  "tasks",
  { id: t.identity(), title: t.text(), status: t.text() },
  {
    presets: { pending: (q) => q.where({ status: "pending" }) },
  },
);
export const app = schema({ tables: [tasks] });
```

## Validation

`validation.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { v, validators } from "okmodel/validate";

const tasks = table("tasks", {
  id: t.identity(),
  title: t.varchar(8).validate([v.trim(), v.min(1, "title_required")]),
});
export const app = schema({ tables: [tasks] });
export const shapes = validators(app);
```

## Transactions

`transactions.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/postgresjs";

const notes = table("notes", { id: t.identity(), title: t.text() });
const app = schema({ tables: [notes] });

export async function save(url: string, title: string): Promise<void> {
  await using db = connect(url, { schema: app });
  await db.tx(async (tx) => {
    await tx.notes.insert({ title });
  });
}
```

## Batch and locks

`batch.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/postgresjs";

const notes = table("notes", { id: t.identity(), title: t.text() });
const app = schema({ tables: [notes] });

export async function run(url: string, id: string): Promise<void> {
  await using db = connect(url, { schema: app });
  await db.batch([
    db.notes.update({ where: { id }, set: { title: "next" } }),
    db.notes.delete({ where: { title: "old" } }),
  ]);
  await db.tx(async (tx) => {
    await tx.notes.find({ where: { id }, limit: 1, lock: Lock.update, wait: Wait.skip });
    await tx.advisoryLock("notes");
  });
}
```

## Traits

`traits.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { timestamps } from "okmodel/traits";

const notes = table("notes", { id: t.identity(), title: t.text() }, { traits: [timestamps()] });
export const app = schema({ tables: [notes] });
```

## Archive

`archive.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/postgresjs";
import { archivable } from "okmodel/traits";

const lists = table(
  "lists",
  { id: t.identity() },
  { traits: [archivable({ cascade: ["tasks"] })] },
);
const tasks = table(
  "tasks",
  { id: t.identity(), listId: t.bigint().references("lists") },
  { traits: [archivable()] },
);
const app = schema({ tables: [lists, tasks] });

export async function hide(url: string, id: string): Promise<void> {
  await using db = connect(url, { schema: app });
  const archived = await db.lists.archive({ where: { id } });
  await db.lists.onlyArchived().restore({ archiveId: archived.archiveId });
}
```

## Tenancy

`tenancy.ts`:

```ts
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";

const notes = table("notes", { id: t.identity(), title: t.text() });
const countries = table("countries", { id: t.identity() }, { tenancy: global("shared") });
export const app = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes, countries],
});
```

## Extensions

`extensions.ts`:

```ts
import { extension } from "okmodel/ext";
import { index, schema, table, t } from "okmodel/pg";
import { pgTrgm } from "okmodel/pg/pg_trgm";

const trigram = pgTrgm();
const people = table(
  "people",
  { email: t.citext(), title: t.text() },
  { indexes: (column) => [index(column.title.ops(trigram.ops.gin)).using("gin")] },
);
export const app = schema({ extensions: [extension("citext"), trigram], tables: [people] });
```

## Domains

`domains.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

export const app = schema({
  tables: [table("people", { n: t.domain("pos", t.integer(), sql`((VALUE > 0))`) })],
});
```

## Functions

`functions.ts`:

```ts
import { fn } from "okmodel/fn";
import { schema, table, t } from "okmodel/pg";

const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });
export const app = schema({
  tables: [tasks],
  functions: [
    fn("slug", {
      arguments: [{ name: "title", type: t.text() }],
      returns: t.text(),
      language: "plpgsql",
      body: sql`begin return title; end`,
      dependsOn: [tasks],
    }),
  ],
});
```

## Triggers

`triggers.ts`:

```ts
import { fn, trigger } from "okmodel/fn";
import { schema, table, t } from "okmodel/pg";

const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });
const touch = fn("touch", {
  returns: triggerType,
  language: "plpgsql",
  volatility: "volatile",
  body: sql`begin return new; end`,
  dependsOn: [tasks],
});
export const app = schema({
  tables: [tasks],
  functions: [touch],
  triggers: [
    trigger("tasks_touch", {
      on: tasks,
      timing: "before",
      events: ["update"],
      level: "row",
      calls: touch,
    }),
  ],
});
```

## Views

`views.ts`:

```ts
import { index, not, schema, table, t } from "okmodel/pg";
import { materializedView, view } from "okmodel/view";

const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });
export const app = schema({
  tables: [tasks],
  views: [
    view("active", { tables: [tasks] }, (q) => q.tasks.find({ where: { title: not(null) } })),
    materializedView(
      "sums",
      {
        tables: [tasks],
        refresh: "concurrently",
        indexes: (columns) => [index(columns.id).unique()],
      },
      (q) => q.tasks.find({ select: ["id", "title"] }),
    ),
  ],
});
```

## Roles and grants

`roles.ts`:

```ts
import { defineConfig } from "okmodel/migrate";

const url = process.env.DATABASE_URL;
if (url === undefined || url.length === 0) throw new Error("DATABASE_URL is not set");

export default defineConfig({
  schema: "./schema.ts",
  database: url,
  roles: { migration: { name: "okm_migrate", env: "MIGRATE_DATABASE_URL" }, app: { name: "okm_app", env: "APP_DATABASE_URL" } },
});
```

## Topology

`replicas.ts`:

```ts
import { connect } from "okmodel/pg/postgresjs";
import { Consistency, Fallback, Select, topology } from "okmodel/pg/topology";

import schema from "./schema.ts";

const url = process.env.DATABASE_URL;
if (url === undefined || url.length === 0) throw new Error("DATABASE_URL is not set");
const east = process.env.REPLICA_URL;
if (east === undefined || east.length === 0) throw new Error("REPLICA_URL is not set");
const west = process.env.REPLICA_URL_WEST ?? east;

const endpoints = {
  primary: url,
  replicas: [{ url: east, weight: 2, name: "east" }, west],
};

const db = await connect(
  topology({
    ...endpoints,
    routing: { probe: "1s", fallback: Fallback.primary, consistency: Consistency.session, select: Select.weighted },
  }),
  {
    schema,
    onRoute(event) {
      // { op: "read", endpoint: "east", reason: "auto:east" }
      void event;
    },
  },
);

await db.notes.find({ limit: 50 });
await db.notes.find({ limit: 50, route: "primary" });
await db.notes.find({ limit: 50, route: "replica" });
const replica = db.route("replica");
await replica.notes.find({ limit: 50 });
await db.close();

const eventual = await connect(topology({ ...endpoints, routing: { consistency: Consistency.eventual } }), {
  schema,
});
await eventual.notes.find({ limit: 50 });
await eventual.close();

for (const select of [Select.roundRobin, Select.leastConnections, Select.latencyAware]) {
  const client = await connect(topology({ ...endpoints, routing: { select } }), { schema });
  await client.notes.find({ limit: 1 });
  await client.close();
}

const custom = await connect(
  topology({
    ...endpoints,
    routing: {
      select(candidates) {
        return candidates[0] ?? "east";
      },
    },
  }),
  { schema },
);
await custom.notes.find({ limit: 1 });
await custom.close();
```

## okm ext and okm doctor

```text
okm ext list
okm ext verify
okm ext scaffold pg_trgm
okm ext test ./pg-trgm.ts
okm doctor
okm doctor OKM1811
```
