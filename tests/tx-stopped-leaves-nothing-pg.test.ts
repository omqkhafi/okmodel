/**
 * A rejected `tx()` leaves nothing behind.
 *
 * A transaction stopped by `signal` or `timeout` must never see a later statement of its own
 * handle run on the connection. The statement used to reach the driver after the abort had
 * already sent `ROLLBACK`, ran as autocommit, and committed. Now the statement is refused where
 * it is handed to the driver, and a transaction stopped with a statement running closes its
 * connection instead of rolling back and releasing it.
 *
 * The race runs in worker processes: the window is the first load of the watch module, so each
 * lane starts cold. Worker: tests/tx-stopped-leaves-nothing.worker.ts.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { fragment, raw, schema, t, table } from "../src/dialects/pg/index.js";
import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";

const notes = table("held_notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });
const gate = await loadPostgresGate();

class Cell {
  ok = "";
}

type Tx = {
  held_notes: { insert(row: { id: string }): Promise<unknown> };
};

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  tx<R>(options: { signal?: AbortSignal }, run: (tx: Tx) => Promise<R>): Promise<R>;
};

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (url: string) => { pool: DriverPool; db: Db };
}[] = [
  {
    name: "postgres.js",
    open: (url) => {
      const pool = openPostgresJs({ url, max: 1 });
      return { pool, db: connectPostgresJs(pool, { schema: app }) as unknown as Db };
    },
  },
  {
    name: "node-postgres",
    open: (url) => {
      const pool = openPg({ url, max: 1 });
      return { pool, db: connectPg(pool, { schema: app }) as unknown as Db };
    },
  },
  {
    name: "bun.sql",
    open: (url) => {
      const pool = openBun({ url, max: 1 });
      return { pool, db: connectBun(pool, { schema: app }) as unknown as Db };
    },
  },
];

/** 8 lanes of 25 tries make the 200 tries of the repro. */
const LANES = 8;
const TRIES = 25;

type Lane = {
  readonly tries: number;
  readonly rejected: number;
  readonly leaked: number;
  readonly next: string;
  readonly clean: boolean;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function lane(driver: string): Promise<Lane> {
  const proc = Bun.spawn(
    ["bun", "tests/tx-stopped-leaves-nothing.worker.ts", driver, String(TRIES)],
    { cwd: repoRoot(), stdout: "pipe", stderr: "pipe", env: process.env },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code, `${stdout}\n${stderr}`).toBe(0);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Lane;
}

async function caught(run: Promise<unknown>): Promise<OkmError> {
  const error = await run.then(
    () => {
      throw new Error("expected the transaction to reject");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(OkmError);
  return error as OkmError;
}

/** Backends of the pool under test. The admin connection is excluded. */
async function backends(
  admin: ReturnType<typeof openPostgres>,
): Promise<{ pid: string; state: string }[]> {
  return admin<{ pid: string; state: string }[]>`
    select pid::text as pid, state from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'
  `;
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: a rejected tx() that was waiting for the connection leaves no row (200 tries)`,
    async () => {
      const lanes = await Promise.all(Array.from({ length: LANES }, () => lane(driver.name)));
      expect(lanes.reduce((sum, each) => sum + each.tries, 0)).toBe(LANES * TRIES);
      // The abort has to land during the wait often enough for the race to be real.
      expect(lanes.reduce((sum, each) => sum + each.rejected, 0)).toBeGreaterThan(0);
      for (const each of lanes) {
        expect(each.leaked).toBe(0);
        expect(each.next).toBe("ok");
        expect(each.clean).toBe(true);
      }
    },
    120_000,
  );

  postgresTest(
    gate,
    `${driver.name}: an abort while a statement runs rolls back and closes the connection`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      const { pool, db } = driver.open(database.url);
      try {
        await admin.unsafe("create table held_notes (id text primary key)");
        await db.connected;
        await db.tx(async () => "warm");
        const before = await backends(admin);
        expect(before).toHaveLength(1);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 100);
        const started = Date.now();
        const error = await caught(
          db.tx({ signal: controller.signal }, async (tx) => {
            await tx.held_notes.insert({ id: "running" });
            await raw(tx.held_notes, Cell, "read", fragment`select pg_sleep(2)::text as ok`);
          }),
        );
        expect(error.kind).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(1_000);
        await sleep(150);
        const rows = await admin<{ n: string }[]>`select count(*)::text as n from held_notes`;
        expect(rows[0]?.n).toBe("0");
        // The old backend is gone, and nothing was left open on any backend.
        const after = await backends(admin);
        expect(after.filter((each) => each.state === "idle in transaction")).toEqual([]);
        expect(after.some((each) => each.pid === before[0]?.pid)).toBe(false);
        expect(await db.tx(async () => "ok")).toBe("ok");
        const stats = pool.stats();
        expect(stats.idle).toBe(stats.size);
        expect(stats.inflight).toBe(0);
        expect(stats.waiting).toBe(0);
      } finally {
        await db.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    30_000,
  );

  postgresTest(
    gate,
    `${driver.name}: an abort while COMMIT runs still settles with the commit`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      const { db } = driver.open(database.url);
      try {
        await admin.unsafe("create table held_notes (id text primary key)");
        // A deferred trigger makes COMMIT itself take 400 ms.
        await admin.unsafe(`
          create function slow_commit() returns trigger language plpgsql as
            $$ begin perform pg_sleep(0.4); return null; end $$;
          create constraint trigger slow_commit after insert on held_notes
            deferrable initially deferred for each row execute function slow_commit();
        `);
        await db.connected;
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        const outcome = await db
          .tx({ signal: controller.signal }, async (tx) => {
            await tx.held_notes.insert({ id: "committing" });
          })
          .then(
            () => "committed",
            (error: unknown) => String(Reflect.get(Object(error), "kind")),
          );
        await sleep(150);
        const rows = await admin<{ n: string }[]>`select count(*)::text as n from held_notes`;
        // The answer and the table agree: a commit that resolved is there, one that did not is not.
        expect(rows[0]?.n).toBe(outcome === "committed" ? "1" : "0");
        expect(outcome).toBe("committed");
        expect(await db.tx(async () => "ok")).toBe("ok");
      } finally {
        await db.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    30_000,
  );
}
