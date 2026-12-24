/**
 * A scoped statement commits and clears its connection in one message
 * (`decision:a-scoped-statement-commits-and-clears-in-one-message`).
 *
 * Real PostgreSQL on postgres.js, node-postgres and Bun.sql, and PGlite, which keeps one statement
 * per query. A scoped write and stream put `begin`, `set_config`, the statement, and one message
 * that commits and clears on the wire. A scoped read is one round trip on postgres.js and
 * node-postgres (`tests/read-unit-pg.test.ts`), and four on Bun.sql. A failure in each position leaves the connection
 * clean for its next user: no setting, no open transaction, no advisory lock, and the client's
 * startup `search_path`. Two tenants interleaved on a pool of one never see each other's rows.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/scoped-commit-clear-pg.test.ts`.
 */

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool, ExecuteOptions } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { Consistency, topology } from "../src/runtime/pg/topology.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { wrapPool } from "../src/runtime/tenancy/scope-pool.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { readInsertLsn, waitForReplayLsn } from "../packages/harness/src/replication.js";
import { primaryUrl, replicaUrl } from "../packages/harness/src/topology.js";
import { openRlsClient } from "./rls-matrix.js";
import { startWireCounter } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

type Open = (config: {
  url: string;
  max: number;
  searchPath?: string;
}) => DriverPool | Promise<DriverPool>;

const DRIVERS: readonly { readonly name: string; readonly open: Open; readonly wire: boolean }[] = [
  { name: "postgres.js", open: openPostgres, wire: true },
  { name: "pg", open: openPg, wire: true },
  { name: "bun", open: openBun, wire: true },
  {
    name: "PGlite",
    open: (config) =>
      openPglite(config.searchPath === undefined ? {} : { searchPath: config.searchPath }),
    wire: false,
  },
];

/** What the next user of a connection reads about the session the last one left. */
const PROBE = `select
  coalesce(current_setting('app.actor', true), '') as actor,
  coalesce(current_setting('app.dirty', true), '') as dirty,
  current_setting('search_path') as path,
  (now() = statement_timestamp())::text as fresh,
  current_setting('transaction_read_only') as readonly,
  (select count(*) from pg_locks where locktype = 'advisory' and pid = pg_backend_pid())::text as locks`;

/** Session-level state a unit can leave behind: a setting, a path, and an advisory lock. */
const DIRTY = "set_config('app.dirty', '1', false), set_config('search_path', 'pg_catalog', false)";

type Probe = Record<"actor" | "dirty" | "path" | "fresh" | "readonly" | "locks", string>;

/** `fresh` compares two clocks, which PGlite does not keep equal, so it only counts on a server. */
async function probe(pool: DriverPool, server: boolean): Promise<Probe> {
  const row = (await pool.execute(PROBE)).rows[0] ?? [];
  const [actor, dirty, path, fresh, readonly, locks] = row.map(String);
  return {
    actor: actor!,
    dirty: dirty!,
    path: path!,
    fresh: server ? fresh! : "true",
    readonly: readonly!,
    locks: locks!,
  };
}

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

type Case = {
  readonly pool: DriverPool;
  readonly scoped: DriverPool;
  readonly clean: Probe;
  readonly url: string;
  probe(): Promise<Probe>;
  close(): Promise<void>;
};

/** One pool of one connection on its own database, a startup path, and the scope `app.actor = ada`. */
async function open(driver: (typeof DRIVERS)[number], target?: string): Promise<Case> {
  const database = await createIsolatedDatabase();
  const url = target ?? database.url;
  const pool = await driver.open({ url, max: 1, searchPath: "scoped_path" });
  for (const statement of [
    "create schema scoped_path",
    "create table scoped_path.parent (id int primary key)",
    "create table scoped_path.child (id int, parent_id int references scoped_path.parent (id) deferrable initially deferred)",
  ]) {
    await pool.execute(statement);
  }
  const scoped = wrapPool(pool, undefined, [["app.actor", "ada"]], false);
  const check = (): Promise<Probe> => probe(pool, driver.wire);
  const clean = await check();
  expect(clean).toEqual({
    actor: "",
    dirty: "",
    path: "scoped_path",
    fresh: "true",
    readonly: "off",
    locks: "0",
  });
  return {
    pool,
    scoped,
    clean,
    url,
    probe: check,
    async close() {
      await pool.close();
      await database.close();
    },
  };
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: a failure in each position leaves the connection clean`,
    async () => {
      const unit = await open(driver);
      try {
        const dirty = `select ${DIRTY}, pg_advisory_lock(7)::text`;
        // A statement that succeeds still has its session state cleared.
        await unit.scoped.execute(dirty);
        expect(await unit.probe()).toEqual(unit.clean);

        // Statement position: the advisory lock outlives the rollback, and the release drops it.
        const statement = await caught(() =>
          unit.scoped.execute(`select ${DIRTY}, pg_advisory_lock(7)::text, (1 / 0)::text`),
        );
        expect(String((statement as Error).message)).toContain("division by zero");
        expect(await unit.probe()).toEqual(unit.clean);

        // Statement position of a write, which runs as a batch: its commit is the joined one.
        const write = await caught(() =>
          unit.scoped.execute(
            `insert into child values (1, 1) returning (select pg_advisory_lock(7))::text, (1 / 0)::text`,
          ),
        );
        expect(String((write as Error).message)).toContain("division by zero");
        expect(await unit.probe()).toEqual(unit.clean);
        expect((await unit.pool.execute("select count(*) from child")).rows[0]?.[0]).toBe("0");

        // Set_config position: the role does not exist.
        const refused = wrapPool(unit.pool, undefined, [["role", "okm_no_such_role"]], false);
        expect(await caught(() => refused.execute("select 1"))).toBeDefined();
        expect(
          await caught(() => refused.execute("insert into child values (2, 2)")),
        ).toBeDefined();
        expect(await unit.probe()).toEqual(unit.clean);

        // Commit position: a deferred foreign key fails when COMMIT runs, after a dirty statement.
        const commit = await caught(() =>
          unit.scoped.batch([
            { text: `select ${DIRTY}, pg_advisory_lock(7)::text` },
            { text: "insert into scoped_path.child values (3, 3)" },
          ]),
        );
        expect(String((commit as Error).message)).toMatch(/foreign key|violates/i);
        expect(await unit.probe()).toEqual(unit.clean);
        expect((await unit.pool.execute("select count(*) from child")).rows[0]?.[0]).toBe("0");

        // PGlite has no stream, so a scoped stream needs a driver with one.
        if (driver.wire) {
          // A stream that fails on its first fetch, one that finishes, and one the caller abandons.
          const failing = await caught(async () => {
            for await (const _chunk of unit.scoped.stream!(
              `select ${DIRTY}, pg_advisory_lock(7)::text, (1 / (n - 1))::text from generate_series(1, 3) n`,
              undefined,
            )) {
              // The first fetch raises.
            }
          });
          expect(String((failing as Error).message)).toContain("division by zero");
          expect(await unit.probe()).toEqual(unit.clean);

          let chunks = 0;
          for await (const chunk of unit.scoped.stream!(
            `select ${DIRTY}, pg_advisory_lock(7)::text from generate_series(1, 200)`,
            undefined,
          )) {
            chunks += 1;
            expect(chunk.length).toBeGreaterThan(0);
          }
          expect(chunks).toBe(4);
          expect(await unit.probe()).toEqual(unit.clean);

          for await (const _chunk of unit.scoped.stream!(
            `select ${DIRTY}, pg_advisory_lock(7)::text from generate_series(1, 200)`,
            undefined,
          )) {
            break;
          }
          expect(await unit.probe()).toEqual(unit.clean);
        }
      } finally {
        await unit.close();
      }
    },
    90_000,
  );

  postgresTest(
    gate,
    `${driver.name}: an abort and a timeout in the statement leave the connection clean`,
    async () => {
      const unit = await open(driver);
      try {
        if (driver.name === "PGlite") {
          // PGlite cannot cancel a running statement, so the adapter refuses the option up front.
          const refused = await caught(() =>
            unit.scoped.execute("select pg_sleep(30)", undefined, { timeout: 300 }),
          );
          expect((refused as { kind?: string }).kind).toBe("invalid");
          expect(await unit.probe()).toEqual(unit.clean);
          return;
        }
        const slow = `select ${DIRTY}, pg_advisory_lock(7)::text, pg_sleep(30)::text`;
        const timed = await caught(() => unit.scoped.execute(slow, undefined, { timeout: 300 }));
        expect((timed as { kind?: string }).kind).toBe("timeout");
        expect(await unit.probe()).toEqual(unit.clean);

        const controller = new AbortController();
        setTimeout(() => {
          controller.abort();
        }, 300);
        const options: ExecuteOptions = { signal: controller.signal };
        const aborted = await caught(() => unit.scoped.execute(slow, undefined, options));
        expect((aborted as { kind?: string }).kind).toBe("cancelled");
        expect(await unit.probe()).toEqual(unit.clean);

        // A write is a batch, and its statement carries the same options.
        const writing = await caught(() =>
          unit.scoped.execute("insert into parent select (pg_sleep(30))::text::int", undefined, {
            timeout: 300,
          }),
        );
        expect((writing as { kind?: string }).kind).toBe("timeout");
        expect(await unit.probe()).toEqual(unit.clean);
      } finally {
        await unit.close();
      }
    },
    90_000,
  );

  if (!driver.wire) continue;

  postgresTest(
    gate,
    `${driver.name}: the round trips of a scoped read, write and stream`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openAdmin(database.url);
      const relay = await startWireCounter(database.url);
      let pool: DriverPool | undefined;
      try {
        await admin.unsafe("create table notes (id int primary key, body text)");
        await admin.unsafe("insert into notes values (1, 'a'), (2, 'b'), (3, 'c')");
        pool = await driver.open({ url: relay.url, max: 1 });
        const scoped = wrapPool(pool, undefined, [["app.actor", "ada"]], false);
        const trips = async (run: () => Promise<unknown>): Promise<number> => {
          // The first call warms the statement caches. The second is what a running app sends.
          await run();
          relay.reset();
          await run();
          return relay.count().roundTrips;
        };
        // Bun.sql awaits each statement. The other two send the read unit in one.
        const read = driver.name === "bun" ? 4 : 1;
        expect(await trips(() => scoped.execute("select id from notes where id = $1", ["1"]))).toBe(
          read,
        );
        expect(
          await trips(() => scoped.execute("update notes set body = $1 where id = $2", ["x", "1"])),
        ).toBe(4);
        const drain = async (): Promise<void> => {
          for await (const _chunk of scoped.stream!("select id from notes", undefined)) {
            // Draining is the measured call.
          }
        };
        // begin, set_config, declare, a fetch with rows, a fetch with none, close, commit.
        expect(await trips(drain)).toBe(7);
      } finally {
        await pool?.close();
        await relay.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}

const notes = table("notes", { id: t.identity(), title: t.text() });
const app = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});
const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22";

for (const driver of ["postgres.js", "pg", "Bun.sql", "PGlite"] as const) {
  postgresTest(
    gate,
    `${driver}: two tenants interleaved on a pool of one never see a foreign row`,
    async () => {
      const client = await openRlsClient(driver, app, { max: 1 });
      try {
        const a = client.db.for({ tenantId: A }).with({});
        const b = client.db.for({ tenantId: B }).with({});
        await a.notes.insert({ title: "a" });
        await b.notes.insert({ title: "b" });
        const foreign: string[] = [];
        const round = async (scope: typeof a, mine: string): Promise<void> => {
          const rows = (await scope.notes.find({ limit: 10 })) as { title: string }[];
          for (const row of rows) if (row.title !== mine) foreign.push(row.title);
          if (rows.length !== 1) foreign.push(`count ${String(rows.length)}`);
        };
        for (let at = 0; at < 1_000; at += 1) {
          await Promise.all([
            round(a, "a"),
            round(b, "b"),
            round(at % 2 === 0 ? a : b, at % 2 === 0 ? "a" : "b"),
          ]);
        }
        expect(foreign).toEqual([]);
        const [[left]] = (await client.admin(
          "select count(*)::text from pg_stat_activity where datname = current_database() and state like 'idle in transaction%'",
        )) as [[string]];
        expect(left).toBe("0");
      } finally {
        await client.close();
      }
    },
    120_000,
  );
}

const mirrored = table("sc_mirrored", { id: t.text().primaryKey(), title: t.text() });
const mirror = schema({ casing: "snake", tables: [mirrored] });
const settings = sessionSettings({ actor: { name: "app.actor", type: "text" } });

type Mirror = {
  with(values: { actor: string }): {
    sc_mirrored: { find(query: { limit: number; route: "replica" }): Promise<readonly object[]> };
  };
  close(): Promise<void>;
};

for (const [name, connect] of [
  ["postgres.js", connectPostgres],
  ["pg", connectPg],
  ["bun", connectBun],
] as const) {
  postgresTest(
    gate,
    `${name}: the round trips of a scoped replica read`,
    async () => {
      const admin = openAdmin(primaryUrl());
      const relay = await startWireCounter(replicaUrl("a"));
      let db: Mirror | undefined;
      try {
        await admin.unsafe(
          "create table if not exists sc_mirrored (id text primary key, title text not null)",
        );
        await admin.unsafe("insert into sc_mirrored values ('a', 'A') on conflict do nothing");
        await waitForReplayLsn("a", await readInsertLsn(admin));
        db = (await (connect as (...args: unknown[]) => unknown)(
          topology({
            primary: primaryUrl(),
            replicas: [{ url: relay.url, name: "a" }],
            routing: { probe: 60_000, consistency: Consistency.eventual },
          }),
          { schema: mirror, session: settings, max: 1 },
        )) as Mirror;
        const read = (): Promise<readonly object[]> =>
          db!.with({ actor: "ada" }).sc_mirrored.find({ limit: 1, route: "replica" });
        expect((await read()).length).toBe(1);
        relay.reset();
        expect((await read()).length).toBe(1);
        expect(relay.count().roundTrips).toBe(name === "bun" ? 4 : 1);
      } finally {
        await db?.close();
        await relay.close();
        await admin.unsafe("drop table if exists sc_mirrored");
        await admin.end({ timeout: 5 });
      }
    },
    90_000,
  );
}
