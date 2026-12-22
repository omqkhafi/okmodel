/**
 * The wake cause, the WAL gate on floor runs, and statements that touch no row
 * (decision:floor-runs-only-when-the-wal-moved).
 *
 * Every test runs against a real database, with the triggers a migration installs.
 */

import { expect } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { one, schema, table, t } from "../src/dialects/pg/index.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { replicaUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { listen } from "../src/runtime/pg/listen.js";
import { From, watch, type WakeCause, type WatchWake } from "../src/runtime/pg/watch.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { via } from "../src/runtime/tenancy/via.js";
import type { WatchState, WatchStats } from "../src/runtime/types.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

type Sql = ReturnType<typeof openPostgres>;
type Sub = {
  readonly state: WatchState;
  readonly stats: WatchStats;
  run(): Promise<void>;
  stop(): Promise<void>;
};
type Api = { watch(...args: unknown[]): Sub };
type Db = Record<string, Api> & { unscoped(reason: string): Db; close(): Promise<void> };

const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);
const other = table("other", { id: t.integer() });
const app = schema({ casing: "snake", tables: [orders, other] });

async function migrate(built: { readonly catalog: Catalog }, sql: Sql): Promise<void> {
  const plan = planMigration({
    before: catalog([]),
    after: built.catalog,
    schema: "public",
    name: "create",
  });
  for (const step of plan.steps) await sql.unsafe(step.sql);
}

async function withDb(
  built: { readonly catalog: Catalog },
  run: (db: Db, sql: Sql, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const db = connect(database.url, { schema: built as never, max: 4 }) as unknown as Db;
  try {
    await migrate(built, sql);
    await run(db, sql, database.url);
  } finally {
    await db.close();
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

/**
 * Floor runs are skipped. The WAL belongs to the whole cluster, so a first tick can still see
 * another database's commit or an autovacuum.
 */
async function idle(sub: Sub): Promise<void> {
  await until(() => sub.stats.skips >= 2, 20_000);
}

/**
 * Waits for `count` skipped floor runs with no handler call among them. A write anywhere in the
 * cluster moves the WAL and runs the floor once, so a call starts the window over.
 */
async function quiet(sub: Sub, count: number, calls: () => number): Promise<void> {
  let from = { skips: sub.stats.skips, calls: calls() };
  await until(() => {
    if (calls() !== from.calls) from = { skips: sub.stats.skips, calls: calls() };
    return sub.stats.skips >= from.skips + count;
  }, 40_000);
}

const terminateListener = `select pg_terminate_backend(pid) from pg_stat_activity
  where datname = current_database() and pid <> pg_backend_pid() and query ilike '%listen%'`;

postgresTest(
  gate,
  "a wake says why: start, notify, reconnect, and nothing on an idle floor",
  async () => {
    await withDb(app, async (db, sql) => {
      const causes: WakeCause[] = [];
      const sub = db.orders!.watch({ maxLag: "1s" }, (wake: WatchWake) => {
        causes.push(wake.cause);
      });
      await sub.run();
      expect(causes).toEqual(["start"]);
      expect(sub.state).toBe("push");

      await sql.unsafe(`insert into orders values (1, 'open')`);
      await until(() => causes.includes("notify"));

      await quiet(sub, 2, () => causes.length);

      // A write while the socket is down is announced by nobody, and is not lost.
      causes.length = 0;
      await sql.unsafe(terminateListener);
      await sql.unsafe(`insert into orders values (2, 'open')`);
      await until(() => causes.includes("reconnect"));
      expect(["reconnect", "floor"]).toContain(causes[0]!);
      await sub.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "the floor runs when the WAL moved: another table, and a write no trigger saw",
  async () => {
    await withDb(app, async (db, sql) => {
      const seen: number[] = [];
      const causes: WakeCause[] = [];
      const live = db.orders!.watch(
        { query: { limit: 10 }, maxLag: "1s" },
        (rows: readonly unknown[]) => void seen.push(rows.length),
      );
      const wake = db.orders!.watch({ maxLag: "1s" }, (value: WatchWake) => {
        causes.push(value.cause);
      });
      await live.run();
      await wake.run();
      await idle(wake);

      await sql.unsafe(`insert into other values (1)`);
      await until(() => causes.includes("floor"));

      // `replica` turns ordinary triggers off, so no notification is sent.
      const wakes = live.stats.wakes;
      await sql.unsafe(
        `begin; set local session_replication_role = replica; insert into orders values (1, 'open'); commit`,
      );
      await until(() => seen.at(-1) === 1);
      expect(live.stats.wakes).toBe(wakes);
      await live.stop();
      await wake.stop();
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a standby is gated on the replay position",
  async () => {
    const database = await createIsolatedDatabase();
    const primary = openPostgres(database.url);
    const target = new URL(database.url);
    const replica = new URL(replicaUrl("a"));
    replica.pathname = target.pathname;
    try {
      await migrate(app, primary);
      const standby = openPostgres(replica.href);
      try {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const found = await standby
            .unsafe(`select to_regclass('public.orders')::text as t`)
            .catch(() => []);
          if (found[0]?.t !== undefined && found[0].t !== null) break;
          await Bun.sleep(50);
        }
        const position = await standby.unsafe(`select pg_is_in_recovery() as r`);
        expect(position[0]?.r).toBe(true);
      } finally {
        await standby.end({ timeout: 5 });
      }
      const db = connect(replica.href, { schema: app, max: 2 }) as unknown as Db;
      try {
        const seen: number[] = [];
        const sub = db.orders!.watch(
          { query: { limit: 10 }, maxLag: "1s" },
          (rows: readonly unknown[]) => void seen.push(rows.length),
        );
        await sub.run();
        expect(sub.state).toBe("poll");
        // The insert position is refused on a standby. A skip means the replay position was read.
        await idle(sub);
        await primary.unsafe(`insert into orders values (1, 'open')`);
        await until(() => seen.at(-1) === 1);
        await sub.stop();
      } finally {
        await db.close();
      }
    } finally {
      await primary.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a pool whose position query throws keeps the floor of before, and is asked once",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const real = open({ url: database.url, max: 4 } as never);
    let asked = 0;
    const pool: DriverPool = {
      ...real,
      execute: (text, params, options) => {
        if (!text.includes("pg_is_in_recovery")) return real.execute(text, params, options);
        asked += 1;
        return Promise.reject(new Error("no such function"));
      },
    };
    const db = connect(pool, { schema: app, listen: database.url }) as unknown as Db;
    try {
      await migrate(app, sql);
      let calls = 0;
      const sub = db.orders!.watch({ maxLag: "1s" }, () => {
        calls += 1;
      });
      await sub.run();
      await until(() => calls >= 3);
      expect(sub.stats.skips).toBe(0);
      expect(asked).toBe(1);
      await sub.stop();
    } finally {
      await db.close();
      await real.close();
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "an idle named feed stops writing, so it does not wake every other floor",
  async () => {
    const notes = table(
      "notes",
      { id: t.integer().primaryKey() },
      { watch: watch({ feed: { keep: "1d" } }) },
    );
    const built = schema({ casing: "snake", tables: [notes, orders] });
    await withDb(built, async (db, sql) => {
      const seen: unknown[] = [];
      const first = db.notes!.watch("first", { maxLag: "1s" }, (changes: readonly unknown[]) => {
        seen.push(...changes);
      });
      const second = db.notes!.watch("second", { maxLag: "1s" }, () => undefined);
      let wakes = 0;
      const wake = db.orders!.watch({ maxLag: "1s" }, () => {
        wakes += 1;
      });
      await Promise.all([first.run(), second.run(), wake.run()]);
      await sql.unsafe(`insert into notes values (1)`);
      await until(() => seen.length === 1);
      await idle(first);
      await idle(second);
      await idle(wake);
      await quiet(wake, 3, () => wakes);
      await Promise.all([first.stop(), second.stop(), wake.stop()]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a listener is told why, and skips an idle floor",
  async () => {
    await withDb(app, async (db, sql) => {
      const causes: WakeCause[] = [];
      const sub = listen(db as never, "jobs", { maxLag: "1s" }, (wake) => {
        causes.push(wake.cause);
      });
      await sub.run();
      await idle(sub as unknown as Sub);
      await sql.unsafe(`select pg_notify('jobs', '')`);
      await until(() => causes.includes("notify"));
      expect(causes[0]).toBe("start");
      await sub.stop();
    });
  },
  40_000,
);

const key = () => t.integer().primaryKey();
const organizations = table("organizations", { id: key() });
const notes = table("notes", { id: key() }, { watch: watch() });
const projects = table(
  "projects",
  { id: key(), organizationId: t.integer().references("organizations") },
  {
    tenancy: via("organization"),
    relations: { organization: one("organizations", "organizationId") },
    watch: watch(),
  },
);
const events = table(
  "events",
  { id: key(), name: t.text() },
  { watch: watch({ feed: { keep: "1d" } }) },
);
const jobs = table(
  "jobs",
  { id: key(), projectId: t.integer().references("projects") },
  {
    tenancy: via("project.organization"),
    relations: { project: one("projects", "projectId") },
    watch: watch(),
  },
);
const tenants = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  tables: [organizations, notes, projects, jobs, events],
});

postgresTest(
  gate,
  "a statement that touches no row sends no notification; a row and a truncate do",
  async () => {
    const plain = schema({
      casing: "snake",
      tables: [
        table("plain", { id: key(), v: t.integer() }, { watch: watch() }),
        table("fed", { id: key(), v: t.integer() }, { watch: watch({ feed: { keep: "1d" } }) }),
      ],
    });
    for (const [built, names, columns] of [
      [plain, ["plain", "fed"], "(id, v) values (1, 1)"],
      [tenants, ["notes", "events"], ""],
    ] as const) {
      await withDb(built, async (_db, sql, url) => {
        const listener = openPostgres(url);
        const got: string[] = [];
        try {
          for (const name of names) {
            const channel = `okm_w_${name}`;
            await listener.listen(channel, (payload) => void got.push(`${channel}:${payload}`));
          }
          for (const name of names) {
            const channel = `okm_w_${name}`;
            const one =
              columns !== ""
                ? columns
                : name === "events"
                  ? "(id, tenant_id, name) values (1, 'acme', 'a')"
                  : "(id, tenant_id) values (1, 'acme')";
            const sent = async (statement: string): Promise<number> => {
              got.length = 0;
              await sql.unsafe(statement);
              // Delivery is in commit order, so the sentinel arrives after what was sent.
              await sql.unsafe(`select pg_notify('${channel}', 'done')`);
              await until(() => got.includes(`${channel}:done`));
              return got.length - 1;
            };
            expect(await sent(`update ${name} set id = id where false`)).toBe(0);
            expect(await sent(`delete from ${name} where id = -1`)).toBe(0);
            expect(await sent(`insert into ${name} select * from ${name} where false`)).toBe(0);
            expect(await sent(`insert into ${name} ${one}`)).toBe(1);
            expect(await sent(`insert into ${name} ${one} on conflict do nothing`)).toBe(0);
            expect(await sent(`update ${name} set id = id`)).toBe(1);
            expect(await sent(`delete from ${name}`)).toBe(1);
            expect(await sent(`truncate ${name}`)).toBe(1);
          }
          if (built === tenants) {
            // The via() tables, push only: the same rule.
            for (const name of ["projects", "jobs"]) {
              const channel = `okm_w_${name}`;
              await listener.listen(channel, (payload) => void got.push(`${channel}:${payload}`));
              got.length = 0;
              await sql.unsafe(`delete from ${name} where false`);
              await sql.unsafe(`update ${name} set id = id where false`);
              await sql.unsafe(`select pg_notify('${channel}', 'done')`);
              await until(() => got.includes(`${channel}:done`));
              expect(got).toEqual([`${channel}:done`]);
            }
          }
        } finally {
          await listener.end({ timeout: 5 });
        }
      });
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a named consumer's first pass is a full pass, whatever the floor skips later",
  async () => {
    const fed = table("fed", { id: key() }, { watch: watch({ feed: { keep: "1d" } }) });
    await withDb(schema({ casing: "snake", tables: [fed] }), async (db, sql) => {
      await sql.unsafe(`insert into fed values (1)`);
      const seen: unknown[] = [];
      const sub = db.fed!.watch(
        "all",
        { from: From.start, maxLag: "1s" },
        (changes: readonly unknown[]) => void seen.push(...changes),
      );
      await until(() => seen.length === 1);
      // Written past the trigger's notification: the floor finds it.
      await sql.unsafe(
        `insert into okm_changes (xid, rel, op, key) values (pg_current_xact_id(), 'fed', 'insert', '{"id": 2}')`,
      );
      await until(() => seen.length === 2);
      await sub.stop();
    });
  },
  30_000,
);
