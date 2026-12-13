/**
 * A connection that was sent a cancel is closed, not returned to the pool.
 *
 * PostgreSQL delivers a CancelRequest to the backend, not to a statement. When
 * the statement has already finished, the cancel lands on the next statement the
 * same connection runs, and that unrelated statement fails with `57014`.
 * node-postgres and postgres.js both sent such cancels (`fix-pg-cancel-discards-connection`).
 * The loops below run on a pool of one connection, so every next statement uses the
 * connection the aborted call just released. Bun.sql, Neon, and PGlite send no cancel.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import type { DriverConnection, DriverPool } from "../src/contracts/driver.js";

const gate = await loadPostgresGate();

const DRIVERS: readonly { readonly name: string; readonly open: (url: string) => DriverPool }[] = [
  { name: "node-postgres", open: (url) => openPg({ url, max: 1 }) },
  { name: "postgres.js", open: (url) => openPostgresJs({ url, max: 1 }) },
];

/** A statement that ends about when the abort fires, so the cancel can arrive late. */
const SHORT = "select pg_sleep(0.001)";
/**
 * The statement that follows the abort. It runs long enough that a late
 * cancel still finds it running; `select 1` would hide most of the window.
 */
const NEXT = "select pg_sleep(0.005)";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function backendOf(pool: Pick<DriverPool, "execute">): Promise<string> {
  const result = await pool.execute("select pg_backend_pid()::text", []);
  return String(result.rows[0]?.[0]);
}

async function reserve(pool: DriverPool): Promise<DriverConnection> {
  if (pool.reserve === undefined) throw new Error("the driver cannot reserve a connection");
  return pool.reserve();
}

/** The next statement's failure, as `57014` or a `cancelled` / `timeout` kind. */
function strayCancel(error: unknown): boolean {
  const kind = Reflect.get(Object(error), "kind");
  const code = Reflect.get(Object(Reflect.get(Object(error), "cause")), "code");
  return kind === "cancelled" || kind === "timeout" || code === "57014";
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: an aborted call never leaves a stray cancel for the next statement`,
    async () => {
      const database = await createIsolatedDatabase();
      const pool = driver.open(database.url);
      let stray = 0;
      try {
        await backendOf(pool);
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const abort = new AbortController();
          const call = pool.execute(SHORT, [], { signal: abort.signal }).catch(() => undefined);
          await sleep(Math.random() * 3);
          abort.abort();
          await call;
          try {
            await pool.execute(NEXT, []);
          } catch (error) {
            if (!strayCancel(error)) throw error;
            stray += 1;
          }
        }
        expect(stray).toBe(0);
      } finally {
        await pool.close();
        await database.close();
      }
    },
    30_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a cancel sent on a reserved connection does not reach the next statement`,
    async () => {
      const database = await createIsolatedDatabase();
      const pool = driver.open(database.url);
      let stray = 0;
      try {
        await backendOf(pool);
        for (let attempt = 0; attempt < 150; attempt += 1) {
          const held = await reserve(pool);
          const abort = new AbortController();
          await held.execute("begin", []);
          const call = held.execute(SHORT, [], { signal: abort.signal }).catch(() => undefined);
          await sleep(Math.random() * 3);
          abort.abort();
          await call;
          await held.release();
          try {
            await pool.execute(NEXT, []);
          } catch (error) {
            if (!strayCancel(error)) throw error;
            stray += 1;
          }
        }
        expect(stray).toBe(0);
      } finally {
        await pool.close();
        await database.close();
      }
    },
    30_000,
  );

  postgresTest(
    gate,
    `${driver.name}: after an abort the pool serves the next call on a new connection`,
    async () => {
      const database = await createIsolatedDatabase();
      const pool = driver.open(database.url);
      try {
        const before = await backendOf(pool);
        const abort = new AbortController();
        const call = pool.execute("select pg_sleep(5)", [], { signal: abort.signal });
        const failure = call.then(
          () => "resolved",
          (error: unknown) => Reflect.get(Object(error), "kind") as unknown,
        );
        await sleep(100);
        abort.abort();
        expect(await failure).toBe("cancelled");
        const after = await backendOf(pool);
        expect(after).not.toBe(before);
        expect(await backendOf(pool)).toBe(after);
        expect(pool.stats()).toEqual({ size: 1, idle: 1, inflight: 0, waiting: 0 });
      } finally {
        await pool.close();
        await database.close();
      }
    },
  );

  postgresTest(
    gate,
    `${driver.name}: a call that was not aborted keeps and reuses its connection`,
    async () => {
      const database = await createIsolatedDatabase();
      const pool = driver.open(database.url);
      try {
        const first = await backendOf(pool);
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const watched = await pool.execute("select pg_backend_pid()::text", [], {
            signal: new AbortController().signal,
            timeout: 5_000,
          });
          expect(String(watched.rows[0]?.[0])).toBe(first);
        }
        const held = await reserve(pool);
        await held.execute("begin", []);
        await held.execute("commit", []);
        await held.release();
        expect(await backendOf(pool)).toBe(first);
        expect(pool.stats()).toEqual({ size: 1, idle: 1, inflight: 0, waiting: 0 });
      } finally {
        await pool.close();
        await database.close();
      }
    },
  );
}
