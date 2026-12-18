/**
 * Live reads that share an in-flight query never get each other's rows.
 *
 * Each case starts the readers in one tick, so the second finds the first in flight.
 */

import { expect } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { gte, inList, lt, notIn, schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

type Rows = readonly Record<string, unknown>[];
type Watched = {
  readonly rows: () => Rows;
  readonly errors: unknown[];
  readonly sub: { run(): Promise<void>; stop(): Promise<void> };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(ready: () => boolean, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(20);
  }
}

/** Starts a live read and keeps its last delivery. */
function follow(source: unknown, query: Record<string, unknown>): Watched {
  let rows: Rows = [];
  const errors: unknown[] = [];
  const sub = (
    source as {
      watch(
        options: object,
        handler: (rows: Rows) => void,
      ): { run(): Promise<void>; stop(): Promise<void> };
    }
  ).watch(
    {
      query: { limit: 50, ...query },
      maxLag: "1s",
      onError: (error: unknown) => {
        errors.push(error);
      },
    },
    (next) => {
      rows = next;
    },
  );
  return { rows: () => rows, errors, sub };
}

async function inDatabase(
  statements: readonly string[],
  run: (url: string, sql: ReturnType<typeof openPostgres>) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    for (const statement of statements) await sql.unsafe(statement);
    await run(database.url, sql);
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

const ids = (rows: Rows): unknown[] => rows.map((row) => row.id);

const items = table("items", { id: t.integer().primaryKey(), label: t.text() }, { watch: watch() });

postgresTest(gate, "gte and lt on one client keep their own rows", async () => {
  const built = schema({ casing: "snake", tables: [items] });
  await inDatabase(
    [
      ...renderCatalog(built.catalog, "public"),
      "insert into items (id, label) values (1, 'a'), (2, 'b')",
    ],
    async (url, sql) => {
      const db = connect(url, {
        schema: built as never,
        max: 4,
      }) as never as Record<string, never>;
      try {
        const high = follow(db.items, {
          where: { id: gte(2) },
          orderBy: { id: "asc" },
        });
        const low = follow(db.items, {
          where: { id: lt(2) },
          orderBy: { id: "asc" },
        });
        const among = follow(db.items, {
          where: { id: inList([1, 2]) },
          orderBy: { id: "asc" },
        });
        const outside = follow(db.items, {
          where: { id: notIn([1, 2]) },
          orderBy: { id: "asc" },
        });
        await Promise.all([high.sub.run(), low.sub.run(), among.sub.run(), outside.sub.run()]);
        await sql.unsafe("insert into items (id, label) values (3, 'c')");
        await waitFor(() => ids(high.rows()).length === 2 && ids(outside.rows()).length === 1);
        await sleep(1_500);
        expect(ids(high.rows())).toEqual([2, 3]);
        expect(ids(low.rows())).toEqual([1]);
        expect(ids(among.rows())).toEqual([1, 2]);
        expect(ids(outside.rows())).toEqual([3]);
        for (const one of [high, low, among, outside]) await one.sub.stop();
      } finally {
        await (db as never as { close(): Promise<void> }).close();
      }
    },
  );
});

const events = table(
  "events",
  { id: t.integer().primaryKey(), at: t.timestamptz() },
  { watch: watch() },
);

postgresTest(gate, "date filters stay apart and a date-only update is delivered", async () => {
  const built = schema({
    casing: "snake",
    tables: [events],
    defaults: { time: "date" },
  });
  await inDatabase(
    [
      ...renderCatalog(built.catalog, "public"),
      "insert into events (id, at) values (1, '2024-01-01T00:00:00Z'), (2, '2024-03-01T00:00:00Z')",
    ],
    async (url, sql) => {
      const db = connect(url, {
        schema: built as never,
        max: 4,
      }) as never as Record<string, never>;
      try {
        const cut = new Date("2024-02-01T00:00:00Z");
        const later = follow(db.events, {
          where: { at: gte(cut) },
          orderBy: { id: "asc" },
        });
        const earlier = follow(db.events, {
          where: { at: lt(cut) },
          orderBy: { id: "asc" },
        });
        const other = follow(db.events, {
          where: { at: gte(new Date("2024-04-01T00:00:00Z")) },
        });
        await Promise.all([later.sub.run(), earlier.sub.run(), other.sub.run()]);
        expect(ids(later.rows())).toEqual([2]);
        expect(ids(earlier.rows())).toEqual([1]);
        expect(other.rows()).toEqual([]);
        await sql.unsafe("update events set at = '2024-03-05T00:00:00Z' where id = 2");
        await waitFor(() => {
          const at = later.rows()[0]?.at;
          return at instanceof Date && at.getTime() === Date.UTC(2024, 2, 5);
        });
        expect(ids(earlier.rows())).toEqual([1]);
        for (const one of [later, earlier, other]) await one.sub.stop();
      } finally {
        await (db as never as { close(): Promise<void> }).close();
      }
    },
  );
});

const counters = table(
  "counters",
  { id: t.integer().primaryKey(), n: t.bigint() },
  { watch: watch() },
);

postgresTest(gate, "a bigint column delivers a live read without onError", async () => {
  const built = schema({
    casing: "snake",
    tables: [counters],
    defaults: { bigint: "bigint" },
  });
  await inDatabase(
    [
      ...renderCatalog(built.catalog, "public"),
      "insert into counters (id, n) values (1, 9007199254740993)",
    ],
    async (url, sql) => {
      const db = connect(url, {
        schema: built as never,
        max: 4,
      }) as never as Record<string, never>;
      try {
        const one = follow(db.counters, { orderBy: { id: "asc" } });
        await one.sub.run();
        expect(one.errors).toEqual([]);
        expect(one.rows()[0]?.n).toBe(9007199254740993n);
        await sql.unsafe("update counters set n = 9007199254740995 where id = 1");
        await waitFor(() => one.rows()[0]?.n === 9007199254740995n);
        expect(one.errors).toEqual([]);
        await one.sub.stop();
      } finally {
        await (db as never as { close(): Promise<void> }).close();
      }
    },
  );
});

const notes = table("notes", { id: t.integer().primaryKey(), owner: t.text() }, { watch: watch() });

postgresTest(gate, "two clients on one pool with different roles do not share rows", async () => {
  const built = schema({ casing: "snake", tables: [notes] });
  const roleA = `ra_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const roleB = `rb_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
  await inDatabase(
    [
      ...renderCatalog(built.catalog, "public"),
      `create role ${roleA} nologin`,
      `create role ${roleB} nologin`,
      `grant ${roleA}, ${roleB} to current_user`,
      `grant usage on schema public to ${roleA}, ${roleB}`,
      `grant select on notes to ${roleA}, ${roleB}`,
      "alter table notes enable row level security",
      `create policy mine_a on notes for select to ${roleA} using (owner = 'a')`,
      `create policy mine_b on notes for select to ${roleB} using (owner = 'b')`,
      "insert into notes (id, owner) values (1, 'a'), (2, 'b'), (3, 'b')",
    ],
    async (url, sql) => {
      const pool = open({ url, max: 4 });
      const settings = (role: string): unknown =>
        sessionSettings({ who: { name: "app.who", type: "text" } }, { role });
      const first = connect(pool, {
        schema: built as never,
        session: settings(roleA) as never,
      }) as never as { with(v: object): Record<string, never> };
      const second = connect(pool, {
        schema: built as never,
        session: settings(roleB) as never,
      }) as never as { with(v: object): Record<string, never> };
      try {
        const a = follow(first.with({ who: "x" }).notes, {
          orderBy: { id: "asc" },
        });
        const b = follow(second.with({ who: "x" }).notes, {
          orderBy: { id: "asc" },
        });
        await Promise.all([a.sub.run(), b.sub.run()]);
        expect(a.errors).toEqual([]);
        expect(b.errors).toEqual([]);
        expect(ids(a.rows())).toEqual([1]);
        expect(ids(b.rows())).toEqual([2, 3]);
        await sql.unsafe("insert into notes (id, owner) values (4, 'a'), (5, 'b')");
        await waitFor(() => ids(a.rows()).length === 2 && ids(b.rows()).length === 3);
        expect(ids(a.rows())).toEqual([1, 4]);
        expect(ids(b.rows())).toEqual([2, 3, 5]);
        await a.sub.stop();
        await b.sub.stop();
      } finally {
        await pool.close();
      }
    },
  );
});
