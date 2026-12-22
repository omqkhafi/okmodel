/**
 * The scoped read unit per driver: it runs scoped, a refused prelude runs nothing, the connection
 * is clean after, and how many round trips it takes.
 *
 * postgres.js, node-postgres, and Neon over WebSocket send the unit under one `Sync`. Bun.sql and
 * PGlite await each statement. The last test runs the two network drivers behind PgBouncer in
 * transaction mode.
 *
 * `bun run db:up`, then `REQUIRE_DOCKER=1 bun test tests/read-unit-pg.test.ts`.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import type { DriverConnection, DriverPool, Statement } from "../src/contracts/driver.js";
import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { Neon, open as openNeon } from "../src/adapters/pg/neon.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { unitRunner } from "../src/runtime/commit-clear.js";
import { preludeOf, runReadOnly } from "../src/runtime/tenancy/scope-pool.js";
import { startNeonLocal } from "../packages/harness/src/neon-local.js";
import { startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { startWireCounter } from "./helpers/wire-counter.js";

const gate = await loadPostgresGate();

const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
const LOGIN = `okm_unit_app_${suffix}`;
const READER = `okm_unit_reader_${suffix}`;
const CLOSED = `okm_unit_closed_${suffix}`;
const PASSWORD = "unit";

const READ = "select body, current_user, current_setting('transaction_read_only') from docs";
const STATE = `select current_user, coalesce(current_setting('app.tenant', true), ''),
  coalesce(current_setting('okm.ctx', true), ''), current_setting('transaction_read_only')`;
const CLEAN = [[LOGIN, "", "", "off"]];

type Driver = {
  readonly name: string;
  /** Round trips of one unit on a warm connection. */
  readonly trips: number;
  readonly pipelined: boolean;
  /** Opens one connection to `url`, through whatever the driver needs. */
  readonly open: (url: string) => Promise<{ pool: DriverPool; close(): Promise<void> }>;
};

const plain = (open: (config: { url: string; max: number }) => DriverPool): Driver["open"] => {
  return (url) => {
    const pool = open({ url, max: 1 });
    return Promise.resolve({ pool, close: () => pool.close() });
  };
};

const DRIVERS: readonly Driver[] = [
  { name: "postgres.js", trips: 1, pipelined: true, open: plain(openPostgres) },
  { name: "node-postgres", trips: 1, pipelined: true, open: plain(openPg) },
  // `begin`, the prelude, the query, and the joined commit, each awaited.
  { name: "Bun.sql", trips: 4, pipelined: false, open: plain(openBun) },
  {
    name: "Neon WebSocket",
    trips: 1,
    pipelined: true,
    open: async (url) => {
      const local = startNeonLocal(url);
      const credentials = new URL(url);
      const pool = await openNeon({
        url: `postgres://${credentials.username}:${credentials.password}@neon.local${credentials.pathname}`,
        transport: Neon.ws,
        max: 1,
      });
      return {
        pool,
        close: async () => {
          await pool.close();
          await local.close();
        },
      };
    },
  },
];

/** A table only the tenant in `app.tenant` can read, a role for the reads, and one the login lacks. */
async function install(url: string): Promise<() => Promise<void>> {
  const admin = openAdmin(url);
  for (const statement of [
    `create role ${LOGIN} login password '${PASSWORD}' nosuperuser nobypassrls`,
    `create role ${READER} nologin`,
    `create role ${CLOSED} nologin`,
    `grant ${READER} to ${LOGIN}`,
    "create table docs (tenant text not null, body text not null)",
    "alter table docs enable row level security",
    "create policy tenant on docs using (tenant = current_setting('app.tenant', true))",
    "insert into docs values ('t1', 'one'), ('t2', 'two')",
    `grant usage on schema public to ${LOGIN}, ${READER}`,
    `grant select on docs to ${LOGIN}, ${READER}`,
  ]) {
    await admin.unsafe(statement);
  }
  return async () => {
    for (const role of [LOGIN, READER, CLOSED]) {
      await admin.unsafe(`drop owned by ${role}`);
      await admin.unsafe(`drop role ${role}`);
    }
    await admin.end({ timeout: 5 });
  };
}

function asLogin(url: string): string {
  const next = new URL(url);
  next.username = LOGIN;
  next.password = PASSWORD;
  return next.toString();
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("the statement ran");
    },
    (error: unknown) => error,
  );
}

async function held<T>(pool: DriverPool, run: (conn: DriverConnection) => Promise<T>): Promise<T> {
  const conn = await pool.reserve!();
  try {
    return await run(conn);
  } finally {
    await conn.release();
  }
}

/** The connection the unit used, asked outside any unit, before and after its release. */
async function expectClean(pool: DriverPool): Promise<void> {
  expect((await pool.execute(STATE)).rows).toEqual(CLEAN);
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: the unit is scoped, a refused prelude runs nothing, and the connection is clean`,
    async () => {
      const database = await createIsolatedDatabase();
      const drop = await install(database.url);
      const relay = await startWireCounter(asLogin(database.url));
      const opened = await driver.open(relay.url);
      const { pool } = opened;
      try {
        const scoped = preludeOf({ value: "t1" }, undefined, READER);
        const read = (conn: DriverConnection, prelude: Statement) =>
          runReadOnly(conn, READ, undefined, prelude, undefined);

        await held(pool, async (conn) => {
          expect(unitRunner(conn) !== undefined).toBe(driver.pipelined);
          await read(conn, scoped);
          relay.reset();
          const result = await read(conn, scoped);
          expect(relay.count().roundTrips).toBe(driver.trips);
          expect(result.rows).toEqual([["one", READER, "on"]]);
          expect((await conn.execute(STATE)).rows).toEqual(CLEAN);
        });
        await expectClean(pool);

        // A role the login is not a member of: today's OKM1923, and the query returns no row.
        await held(pool, async (conn) => {
          relay.reset();
          const error = await refusal(read(conn, preludeOf({ value: "t1" }, undefined, CLOSED)));
          expect(error).toBeInstanceOf(OkmError);
          expect((error as OkmError).code).toBe("OKM1923");
          expect(relay.count().backend.DataRow).toBeUndefined();
          expect(relay.count().backend.ErrorResponse).toBeGreaterThan(0);
          expect((await conn.execute(STATE)).rows).toEqual(CLEAN);
        });
        await expectClean(pool);

        // Any other refused prelude keeps its own SQLSTATE, not the query's "transaction aborted".
        await held(pool, async (conn) => {
          relay.reset();
          const error = await refusal(
            read(conn, { text: "select set_config('nodot', 'x', true)" }),
          );
          const found = error as { sqlstate?: string; code?: string };
          expect(found.sqlstate ?? found.code).toBe("42704");
          expect(relay.count().backend.DataRow).toBeUndefined();
          expect((await conn.execute(STATE)).rows).toEqual(CLEAN);
        });
        await expectClean(pool);

        // A deadline covers the whole unit: it cancels on the server and leaves the pool usable.
        // Neon refuses a timeout on any statement, before and after this change.
        if (driver.name !== "Neon WebSocket") {
          await held(pool, async (conn) => {
            const error = await refusal(
              runReadOnly(conn, "select pg_sleep(5)", undefined, scoped, { timeout: 300 }),
            );
            expect((error as { kind?: string }).kind).toBe("timeout");
          });
          await expectClean(pool);
        }

        // The unit's first statement failing is the case `Sync` covers: nothing behind it runs,
        // so no statement can run outside the transaction `begin` would have opened.
        if (driver.pipelined) {
          await held(pool, async (conn) => {
            relay.reset();
            let failed = -1;
            await refusal(
              unitRunner(conn)!(
                [{ text: "begin read onlyy" }, { text: "select body from docs" }],
                undefined,
                true,
                (index) => {
                  failed = index;
                },
              ),
            );
            expect(failed).toBe(0);
            expect(relay.count().roundTrips).toBe(1);
            expect(relay.count().backend.CommandComplete).toBeUndefined();
            await conn.execute("rollback");
          });
          await expectClean(pool);
        }
      } finally {
        await opened.close();
        await relay.close();
        await drop();
        await database.close();
      }
    },
    60_000,
  );
}

postgresTest(
  gate,
  "PGlite: no runner, the unit is awaited, scoped, and leaves the session clean",
  async () => {
    const pool = await openPglite({});
    try {
      await pool.execute("create role reader nologin");
      await pool.execute("create table docs (body text not null)");
      await pool.execute("insert into docs values ('one')");
      await pool.execute("grant select on docs to reader");
      await held(pool, async (conn) => {
        expect(unitRunner(conn)).toBeUndefined();
        const result = await runReadOnly(
          conn,
          "select body, current_user from docs",
          undefined,
          preludeOf(undefined, undefined, "reader"),
          undefined,
        );
        expect(result.rows).toEqual([["one", "reader"]]);
        const error = await refusal(
          runReadOnly(
            conn,
            "select body from docs",
            undefined,
            { text: "select set_config('nodot', 'x', true)" },
            undefined,
          ),
        );
        expect(String((error as { sqlstate?: string }).sqlstate)).toBe("42704");
      });
      expect((await pool.execute("select current_setting('transaction_read_only')")).rows).toEqual([
        ["off"],
      ]);
    } finally {
      await pool.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "PgBouncer transaction mode: the pipelined unit is scoped and nothing stays on the server",
  async () => {
    const database = await createIsolatedDatabase();
    const drop = await install(database.url);
    const pooler = await startPgbouncer("1.26", 0, 56_571, asLogin(database.url));
    try {
      for (const driver of DRIVERS.filter((d) => d.name !== "Neon WebSocket")) {
        const opened = await driver.open(pooler.url);
        try {
          const scoped = preludeOf({ value: "t1" }, undefined, READER);
          for (let pass = 0; pass < 4; pass += 1) {
            await held(opened.pool, async (conn) => {
              const result = await runReadOnly(conn, READ, undefined, scoped, undefined);
              expect(result.rows).toEqual([["one", READER, "on"]]);
              const error = await refusal(
                runReadOnly(
                  conn,
                  READ,
                  undefined,
                  preludeOf({ value: "t1" }, undefined, CLOSED),
                  undefined,
                ),
              );
              expect((error as OkmError).code).toBe("OKM1923");
            });
            await expectClean(opened.pool);
          }
        } finally {
          await opened.close();
        }
      }
    } finally {
      await pooler.stop();
      await drop();
      await database.close();
    }
  },
  120_000,
);
