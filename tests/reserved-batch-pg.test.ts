/**
 * A batch on a connection the caller still holds leaves that connection's session alone.
 *
 * `reserve()` hands the caller a connection. Until it is released the caller owns its session: a
 * session advisory lock and a `set_config(..., false)` setting survive statements the caller runs on
 * it. A `batch()` on the pool checks out a connection, runs the batch, and releases it, so the
 * batch may join its `COMMIT` with the session clear. A `batch()` on a reserved connection must not:
 * the session is still the caller's.
 *
 * Each driver (postgres.js, node-postgres, Bun.sql) runs the same case against the primary:
 *
 * - a two-statement batch outside a transaction leaves the advisory lock held and the setting set
 * - after the reserved connection is released, the next user has neither
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import type { DriverConnection, DriverPool } from "../src/contracts/driver.js";
import { DRIVERS, driverRuns, type DriverName } from "../packages/harness/src/client-matrix.js";
import { driverTest, loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const gate = await loadPostgresGate();

/** A session advisory lock key this test owns. */
const LOCK_KEY = 727_001;
const MARKER = "okm.reserved_batch";

/** The pool, opened on `driver` with one connection. */
function openPool(driver: DriverName): DriverPool {
  const config = { url: primaryUrl(), max: 1 };
  if (driver === "postgres.js") return openPostgres(config);
  if (driver === "pg") return openPg(config);
  return openBun(config);
}

/** A connection from the pool's `reserve`, which an interactive driver always has. */
async function reserve(pool: DriverPool): Promise<DriverConnection> {
  if (pool.reserve === undefined) throw new Error("expected an interactive driver");
  return pool.reserve();
}

/** The value of one scalar query, as text. */
async function scalar(connection: DriverConnection, text: string): Promise<string> {
  const result = await connection.execute(text, undefined);
  return String(result.rows[0]?.[0] ?? "");
}

/** Whether another session can take the test's advisory lock. A `true` answer is released again. */
async function lockIsFree(admin: postgres.Sql): Promise<boolean> {
  const rows = await admin`select pg_try_advisory_lock(${LOCK_KEY}) as got`;
  const got = rows[0]?.got === true;
  if (got) await admin`select pg_advisory_unlock(${LOCK_KEY})`;
  return got;
}

for (const driver of DRIVERS.filter((name) => name !== "PGlite")) {
  const run = driverTest(gate, driver, driverRuns(driver));

  run(
    `${driver}: a batch on a reserved connection keeps its advisory lock and session setting, and release clears both`,
    async () => {
      const admin = postgres(primaryUrl(), { max: 1, onnotice: () => {} });
      const pool = openPool(driver);
      let held: DriverConnection | undefined;
      let next: DriverConnection | undefined;
      try {
        held = await reserve(pool);
        await held.execute(`select pg_advisory_lock(${LOCK_KEY})`, undefined);
        await held.execute(`select set_config('${MARKER}', 'on', false)`, undefined);
        expect(await lockIsFree(admin)).toBe(false);

        await held.batch([{ text: "select 1" }, { text: "select 2" }], undefined);

        // The reserved caller still owns the session after its own batch.
        expect(await lockIsFree(admin)).toBe(false);
        expect(await scalar(held, `select current_setting('${MARKER}', true)`)).toBe("on");
        await held.release();
        held = undefined;

        // The next user gets a clear session: no setting, no lock.
        next = await reserve(pool);
        expect(await scalar(next, `select coalesce(current_setting('${MARKER}', true), '')`)).toBe(
          "",
        );
        expect(await lockIsFree(admin)).toBe(true);
      } finally {
        // A failed expectation must not leave a checked-out client that blocks the pool's close.
        await held?.release().catch(() => undefined);
        await next?.release().catch(() => undefined);
        await pool.close?.().catch(() => undefined);
        await admin.end({ timeout: 5 });
      }
    },
  );
}
