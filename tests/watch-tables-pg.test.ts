/**
 * A live read wakes for every table it reads, and its state says when it polls.
 *
 * Each proof reads through `maxLag: "5s"` and waits well under it, so a change that arrives by
 * the lag pass fails the wait. A wake is a hint: the handler gets rows from a read, never the payload.
 * See decision:a-live-read-listens-on-every-table-it-reads.
 */

import { expect } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  has,
  many,
  morph,
  morphMany,
  morphTo,
  one,
  schema,
  table,
  t,
} from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";

const gate = await loadPostgresGate();

/** Short lag: a change the push misses arrives here, after the wait below has given up. */
const LAG = "5s";
const QUICK = 2_000;

const likes = table(
  "likes",
  { id: t.integer().primaryKey(), commentId: t.integer().references("comments") },
  { watch: watch() },
);
const comments = table(
  "comments",
  { id: t.integer().primaryKey(), postId: t.integer().references("posts"), body: t.text() },
  { watch: watch(), relations: { likes: many("likes", "commentId") } },
);
// No watch(): nothing notifies when a label changes.
const labels = table("labels", {
  id: t.integer().primaryKey(),
  postId: t.integer().references("posts"),
  name: t.text(),
});
const quiet = table(
  "quiet",
  { id: t.integer().primaryKey(), postId: t.integer().references("posts"), name: t.text() },
  { watch: watch({ notify: false }) },
);
const posts = table(
  "posts",
  { id: t.integer().primaryKey(), title: t.text() },
  {
    watch: watch(),
    relations: {
      comments: many("comments", "postId"),
      labels: many("labels", "postId"),
      quiet: many("quiet", "postId"),
    },
  },
);
const app = schema({ casing: "snake", tables: [posts, comments, likes, labels, quiet] });

const tasks = table(
  "tasks",
  { id: t.id({ supplied: true }), title: t.text() },
  { watch: watch(), relations: { remarks: morphMany("remarks", "commentable") } },
);
const lists = table(
  "lists",
  { id: t.id({ supplied: true }), name: t.text() },
  { watch: watch(), relations: { remarks: morphMany("remarks", "commentable") } },
);
const remarks = table(
  "remarks",
  {
    id: t.id({ supplied: true }),
    body: t.text(),
    commentableType: t.text(),
    commentableId: t.uuid(),
  },
  { watch: watch(), relations: { commentable: morph(["tasks", "lists"]) } },
);
const morphed = schema({ casing: "snake", tables: [tasks, lists, remarks] });

const authors = table(
  "authors",
  { id: t.integer().primaryKey(), name: t.text() },
  { watch: watch() },
);
const articles = table(
  "articles",
  { id: t.integer().primaryKey(), authorId: t.integer().references("authors"), title: t.text() },
  { watch: watch(), relations: { author: one("authors", "authorId") } },
);
const authored = schema({ casing: "snake", tables: [authors, articles] });

const notes = table(
  "notes",
  { id: t.integer().primaryKey(), title: t.text() },
  { watch: watch(), relations: { replies: many("replies", "noteId") } },
);
const replies = table(
  "replies",
  { id: t.integer().primaryKey(), noteId: t.integer().references("notes"), body: t.text() },
  { watch: watch() },
);
const tenant = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [notes, replies],
});

// The clients here are built from several schemas, so a handle is loosely typed.
// oxlint-disable-next-line typescript/no-explicit-any
type Db = any;
type Rows = { id: number; title?: string; comments?: { id: number; likes?: object[] }[] }[];
type Open = typeof connect;
const DRIVERS: readonly (readonly [string, Open])[] = [
  ["postgres.js", connect],
  ["pg", connectPg as unknown as Open],
  ["bun", connectBun as unknown as Open],
];

for (const [name, open] of DRIVERS) {
  postgresTest(
    gate,
    `a live read with an include wakes at once for a change on the included table (${name})`,
    async () => {
      await withApp(app, open, async (db) => {
        await db.posts.insert({ id: 1, title: "first" });
        const seen: Rows[] = [];
        const sub = db.posts.watch(
          {
            query: { where: { id: 1 }, limit: 1, include: { comments: { limit: 20 } } },
            maxLag: LAG,
          },
          (rows: Rows) => {
            seen.push(rows);
          },
        );
        await sub.run();
        expect(sub.state).toBe("push");
        await db.comments.insert({ id: 10, postId: 1, body: "hello" });
        await until(() => seen.at(-1)?.[0]?.comments?.length === 1);
        expect(sub.state).toBe("push");
        await sub.stop();
      });
    },
    30_000,
  );
}

postgresTest(
  gate,
  "a live read with an include wakes at once on PGlite",
  async () => {
    const pool = await openPglite();
    try {
      for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
      const db = (await connectPglite(pool, { schema: app })) as unknown as Db;
      await db.connected;
      await db.posts.insert({ id: 1, title: "first" });
      const seen: Rows[] = [];
      const sub = db.posts.watch(
        {
          query: { where: { id: 1 }, limit: 1, include: { comments: { limit: 20 } } },
          maxLag: LAG,
        },
        (rows: Rows) => {
          seen.push(rows);
        },
      );
      await sub.run();
      expect(sub.state).toBe("push");
      await db.comments.insert({ id: 10, postId: 1, body: "hello" });
      await until(() => seen.at(-1)?.[0]?.comments?.length === 1);
      await sub.stop();
      await db.close();
    } finally {
      await pool.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "an include two levels down wakes for the deepest table",
  async () => {
    await withApp(app, connect, async (db) => {
      await db.posts.insert({ id: 1, title: "first" });
      await db.comments.insert({ id: 10, postId: 1, body: "hello" });
      const seen: Rows[] = [];
      const sub = db.posts.watch(
        {
          query: {
            where: { id: 1 },
            limit: 1,
            include: { comments: { limit: 20, include: { likes: { limit: 20 } } } },
          },
          maxLag: LAG,
        },
        (rows: Rows) => {
          seen.push(rows);
        },
      );
      await sub.run();
      await db.likes.insert({ id: 100, commentId: 10 });
      await until(() => seen.at(-1)?.[0]?.comments?.[0]?.likes?.length === 1);
      expect(sub.state).toBe("push");
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a morph include wakes for each of its target tables",
  async () => {
    const task = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9f01";
    const list = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9f02";
    const note = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9f03";
    await withApp(morphed, connect, async (db) => {
      await db.tasks.insert({ id: task, title: "ship" });
      await db.lists.insert({ id: list, name: "todo" });
      await db.remarks.insert({ id: note, body: "ok", ...morphTo("commentable", "tasks", task) });
      const seen: { commentable?: { title?: string; name?: string } | null }[][] = [];
      const sub = db.remarks.watch(
        { query: { where: { id: note }, limit: 1, include: { commentable: true } }, maxLag: LAG },
        (rows: never) => {
          seen.push(rows);
        },
      );
      await sub.run();
      await db.tasks.update({ where: { id: task }, set: { title: "shipped" } });
      await until(() => seen.at(-1)?.[0]?.commentable?.title === "shipped");
      await db.remarks.update({
        where: { id: note },
        set: { ...morphTo("commentable", "lists", list) },
      });
      await until(() => seen.at(-1)?.[0]?.commentable?.name === "todo");
      await db.lists.update({ where: { id: list }, set: { name: "done" } });
      await until(() => seen.at(-1)?.[0]?.commentable?.name === "done");
      expect(sub.state).toBe("push");
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a relation filter wakes for the filtered table, and a to-one include for its target",
  async () => {
    await withApp(app, connect, async (db) => {
      await db.posts.insert({ id: 1, title: "first" });
      await db.posts.insert({ id: 2, title: "second" });
      const ids: number[][] = [];
      const sub = db.posts.watch(
        {
          query: {
            where: { comments: has({ body: "hot" }) },
            orderBy: { id: "asc" },
            limit: 10,
          },
          maxLag: LAG,
        },
        (rows: Rows) => {
          ids.push(rows.map((row) => row.id));
        },
      );
      await sub.run();
      expect(ids.at(-1)).toEqual([]);
      await db.comments.insert({ id: 10, postId: 2, body: "hot" });
      await until(() => ids.at(-1)?.join() === "2");
      expect(sub.state).toBe("push");
      await sub.stop();
    });
    await withApp(authored, connect, async (db) => {
      await db.authors.insert({ id: 1, name: "Ada" });
      await db.articles.insert({ id: 1, authorId: 1, title: "On engines" });
      const names: (string | undefined)[] = [];
      const sub = db.articles.watch(
        { query: { limit: 10, include: { author: true } }, maxLag: LAG },
        (rows: { author?: { name: string } | null }[]) => {
          names.push(rows[0]?.author?.name);
        },
      );
      await sub.run();
      await db.authors.update({ where: { id: 1 }, set: { name: "Ada L." } });
      await until(() => names.at(-1) === "Ada L.");
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "a computed subquery wakes for the table it counts",
  async () => {
    await withApp(app, connect, async (db) => {
      await db.posts.insert({ id: 1, title: "first" });
      const counts: (number | undefined)[] = [];
      const sub = db.posts.watch(
        {
          query: {
            where: { id: 1 },
            limit: 1,
            computed: { n: (p: { comments: { count(): unknown } }) => p.comments.count() },
          },
          maxLag: LAG,
        } as never,
        (rows: { n?: number }[]) => {
          counts.push(rows[0]?.n);
        },
      );
      await sub.run();
      expect(counts.at(-1)).toBe(0);
      await db.comments.insert({ id: 10, postId: 1, body: "hello" });
      await until(() => counts.at(-1) === 1);
      expect(sub.state).toBe("push");
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "an included table with no push still reads, says poll, warns once, and arrives by maxLag",
  async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await withApp(app, connect, async (db) => {
        await db.posts.insert({ id: 1, title: "first" });
        for (const [relation, tableName] of [
          ["labels", "labels"],
          ["quiet", "quiet"],
        ] as const) {
          warnings.length = 0;
          const seen: { [k: string]: object[] | undefined }[][] = [];
          const sub = db.posts.watch(
            {
              query: { where: { id: 1 }, limit: 1, include: { [relation]: { limit: 5 } } },
              maxLag: "1s",
            },
            (rows: never) => {
              seen.push(rows);
            },
          );
          await sub.run();
          expect(seen.at(-1)?.[0]?.[relation]).toEqual([]);
          expect(sub.state).toBe("poll");
          expect(warnings.filter((text) => text.includes(tableName))).toHaveLength(1);
          expect(warnings[0]).toContain("watch: watch()");
          const again = db.posts.watch(
            { query: { where: { id: 1 }, limit: 1, include: { [relation]: { limit: 5 } } } },
            () => undefined,
          );
          await again.run();
          // One warning for each subscription.
          expect(warnings.filter((text) => text.includes(tableName))).toHaveLength(2);
          await again.stop();
          await db.unsafe?.(`insert into ${tableName} (id, post_id, name) values (1, 1, 'late')`);
          await until(() => (seen.at(-1)?.[0]?.[relation]?.length ?? 0) === 1, 4_000);
          await sub.stop();
        }
      });
    } finally {
      console.warn = original;
    }
  },
  40_000,
);

// The own table never notifies: an include that pushes still has to reach the hub.
const gadgets = table(
  "gadgets",
  { id: t.integer().primaryKey(), title: t.text() },
  {
    watch: watch({ notify: false }),
    relations: { parts: many("parts", "gadgetId") },
  },
);
const widgets = table(
  "widgets",
  { id: t.integer().primaryKey(), title: t.text() },
  {
    watch: watch({ notify: false }),
    relations: { bolts: many("bolts", "widgetId") },
  },
);
const parts = table(
  "parts",
  { id: t.integer().primaryKey(), gadgetId: t.integer().references("gadgets") },
  { watch: watch() },
);
const bolts = table("bolts", {
  id: t.integer().primaryKey(),
  widgetId: t.integer().references("widgets"),
});
const pushOnly = schema({ casing: "snake", tables: [gadgets, parts] });
const noPush = schema({ casing: "snake", tables: [widgets, bolts] });

postgresTest(
  gate,
  "a live read on a notify: false table hears an included table that pushes, within 2 s",
  async () => {
    await withApp(pushOnly, connect, async (db) => {
      await db.gadgets.insert({ id: 1, title: "first" });
      const seen: { [k: string]: object[] | undefined }[][] = [];
      const sub = db.gadgets.watch(
        {
          query: {
            where: { id: 1 },
            limit: 1,
            include: { parts: { limit: 5 } },
          },
          maxLag: "30s",
        },
        (rows: never) => {
          seen.push(rows);
        },
      );
      await sub.run();
      // The own table is polled, so the state stays honest.
      expect(sub.state).toBe("poll");
      await db.unsafe?.("insert into parts (id, gadget_id) values (1, 1)");
      await until(() => (seen.at(-1)?.[0]?.parts?.length ?? 0) === 1, QUICK);
      await sub.stop();
    });
  },
  40_000,
);

postgresTest(
  gate,
  "a live read on a notify: false table opens no LISTEN connection when nothing it reads pushes",
  async () => {
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      await withApp(noPush, connect, async (db) => {
        await db.widgets.insert({ id: 1, title: "first" });
        const sub = db.widgets.watch(
          {
            query: {
              where: { id: 1 },
              limit: 1,
              include: { bolts: { limit: 5 } },
            },
          },
          () => undefined,
        );
        await sub.run();
        const rows = (await db.unsafe!(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and query ilike 'listen %'",
        )) as unknown as { n: number }[];
        expect(rows[0]?.n).toBe(0);
        expect(sub.state).toBe("poll");
        await sub.stop();
      });
    } finally {
      console.warn = warn;
    }
  },
  40_000,
);

postgresTest(
  gate,
  "a scoped live read is woken by its own tenant on an included table, not by another tenant",
  async () => {
    await withApp(tenant, connect, async (db) => {
      const acme = db.for({ tenantId: "acme" });
      const beta = db.for({ tenantId: "beta" });
      await acme.notes.insert({ id: 1, title: "mine" });
      await beta.notes.insert({ id: 2, title: "theirs" });
      const seen: { replies?: object[] }[][] = [];
      const sub = acme.notes.watch(
        { query: { limit: 10, include: { replies: { limit: 10 } } }, maxLag: LAG },
        (rows: never) => {
          seen.push(rows);
        },
      );
      await sub.run();
      const before = { ...sub.stats };
      await beta.replies.insert({ id: 1, noteId: 2, body: "elsewhere" });
      await sleep(500);
      expect(sub.stats.wakes).toBe(before.wakes);
      expect(sub.stats.runs).toBe(before.runs);
      await acme.replies.insert({ id: 2, noteId: 1, body: "here" });
      await until(() => seen.at(-1)?.[0]?.replies?.length === 1);
      expect(sub.stats.wakes).toBe(before.wakes + 1);
      await sub.stop();
    });
  },
  30_000,
);

postgresTest(
  gate,
  "two live reads on one table with different includes keep their own rows",
  async () => {
    await withApp(app, connect, async (db) => {
      await db.posts.insert({ id: 1, title: "first" });
      const plain: Rows[] = [];
      const deep: Rows[] = [];
      const left = db.posts.watch(
        { query: { where: { id: 1 }, limit: 1 }, maxLag: LAG },
        (rows: Rows) => {
          plain.push(rows);
        },
      );
      const right = db.posts.watch(
        {
          query: { where: { id: 1 }, limit: 1, include: { comments: { limit: 20 } } },
          maxLag: LAG,
        },
        (rows: Rows) => {
          deep.push(rows);
        },
      );
      await Promise.all([left.run(), right.run()]);
      await db.comments.insert({ id: 10, postId: 1, body: "hello" });
      await until(() => deep.at(-1)?.[0]?.comments?.length === 1);
      expect(plain.at(-1)?.[0]).toEqual({ id: 1, title: "first" });
      expect("comments" in (plain.at(-1)?.[0] ?? {})).toBe(false);
      await left.stop();
      await right.stop();
    });
  },
  30_000,
);

for (const [name, open] of DRIVERS) {
  postgresTest(
    gate,
    `one commit on two of the tables a read touches is one wake and one read (${name})`,
    async () => {
      await withApp(app, open, async (db) => {
        await db.posts.insert({ id: 1, title: "first" });
        const seen: Rows[] = [];
        const sub = db.posts.watch(
          {
            query: { where: { id: 1 }, limit: 1, include: { comments: { limit: 20 } } },
            maxLag: LAG,
          },
          (rows: Rows) => {
            seen.push(rows);
          },
        );
        await sub.run();
        const before = { ...sub.stats };
        for (let round = 1; round <= 5; round += 1) {
          await db.tx(async (tx: Db) => {
            await tx.posts.update({ where: { id: 1 }, set: { title: `round ${String(round)}` } });
            await tx.comments.insert({ id: round, postId: 1, body: "hello" });
          });
          await until(() => seen.at(-1)?.[0]?.comments?.length === round);
        }
        await sleep(300);
        expect(sub.stats.wakes - before.wakes).toBe(5);
        expect(sub.stats.queries - before.queries).toBe(5);
        await sub.stop();
      });
    },
    30_000,
  );
}

async function withApp(
  built: { readonly catalog: Parameters<typeof renderCatalog>[0] },
  open: Open,
  run: (db: Db) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  const db = open(database.url, { schema: built as never, max: 4 }) as unknown as Db;
  db.unsafe = (text: string) => admin.unsafe(text);
  try {
    for (const statement of renderCatalog(built.catalog, "public")) await admin.unsafe(statement);
    await run(db);
  } finally {
    await db.close();
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

async function until(ready: () => boolean, ms = QUICK): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("the change did not arrive in time");
    await sleep(10);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
