/**
 * One table, one pool of one connection, on postgres.js, node-postgres, Bun.sql, and PGlite.
 *
 * The nested `tx()` tests share it: every statement of a transaction, its savepoints, and the
 * statements of a sibling branch run on the pool's one connection, so what one scope does to
 * another is the same on every driver. The three servers need Docker, PGlite does not.
 */

import { test } from "bun:test";

import { open as openBun } from "../../src/adapters/pg/bunsql.js";
import { open as openPg } from "../../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../../src/adapters/pg/pglite.js";
import { open as openPostgresJs } from "../../src/adapters/pg/postgresjs.js";
import { OkmError } from "../../src/contracts/error.js";
import { schema, t, table } from "../../src/dialects/pg/index.js";
import { connect as connectBun } from "../../src/runtime/pg/bun.js";
import { connect as connectPg } from "../../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../../src/runtime/pg/pglite.js";
import { connect as connectPostgresJs } from "../../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../../packages/harness/src/postgres.js";

const items = table("items", { id: t.text().primaryKey() });
const app = schema({ tables: [items] });
const gate = await loadPostgresGate();

const TABLE = "create table items (id text primary key)";
const SLOW = [
  "create function items_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(0.1); return new; end $$",
  "create trigger items_slow before insert on items for each row execute function items_slow()",
];

export type Items = {
  insert(row: { id: string }): PromiseLike<unknown>;
  find(args?: { limit?: number }): PromiseLike<unknown> & { stream(): AsyncIterable<unknown> };
};

export type Tx = {
  readonly items: Items;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  afterCommit(callback: () => void): void;
};

export type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  tx<R>(options: { signal?: AbortSignal }, run: (tx: Tx) => Promise<R>): Promise<R>;
};

export type Rig = {
  readonly db: Db;
  /** The ids stored, read outside every transaction. */
  stored(): Promise<string[]>;
  /** Deletes every row, outside every transaction. */
  clear(): Promise<void>;
  /** Makes every insert take 100 ms. */
  slowInserts(): Promise<void>;
  close(): Promise<void>;
};

type Driver = { readonly name: string; readonly rig: () => Promise<Rig> };

function server(name: string, open: (url: string) => Db): Driver {
  return {
    name,
    rig: async () => {
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      await admin.unsafe(TABLE);
      const db = open(database.url);
      await db.connected;
      return {
        db,
        stored: async () =>
          (await admin<{ id: string }[]>`select id from items order by id`).map((row) => row.id),
        clear: async () => {
          await admin.unsafe("delete from items");
        },
        slowInserts: async () => {
          for (const statement of SLOW) await admin.unsafe(statement);
        },
        close: async () => {
          await db.close();
          await admin.end({ timeout: 5 });
          await database.close();
        },
      };
    },
  };
}

const SERVERS: readonly Driver[] = [
  server(
    "postgres.js",
    (url) => connectPostgresJs(openPostgresJs({ url, max: 1 }), { schema: app }) as unknown as Db,
  ),
  server(
    "node-postgres",
    (url) => connectPg(openPg({ url, max: 1 }), { schema: app }) as unknown as Db,
  ),
  server(
    "bun.sql",
    (url) => connectBun(openBun({ url, max: 1 }), { schema: app }) as unknown as Db,
  ),
];

const PGLITE: Driver = {
  name: "pglite",
  rig: async () => {
    const pool = await openPglite();
    await pool.execute(TABLE);
    const db = (await connectPglite(pool, { schema: app })) as unknown as Db;
    return {
      db,
      stored: async () =>
        (await pool.execute("select id from items order by id")).rows.map((row) => String(row[0])),
      clear: async () => {
        await pool.execute("delete from items");
      },
      slowInserts: async () => {
        for (const statement of SLOW) await pool.execute(statement);
      },
      close: async () => {
        await db.close();
        await pool.close();
      },
    };
  },
};

/** Registers one test on every driver. */
export function everywhere(
  name: string,
  body: (rig: Rig, driver: string) => Promise<void>,
  timeoutMs = 120_000,
): void {
  for (const driver of [...SERVERS, PGLITE]) {
    const run = async (): Promise<void> => {
      const rig = await driver.rig();
      try {
        await body(rig, driver.name);
      } finally {
        await rig.close();
      }
    };
    const title = `${driver.name}: ${name}`;
    if (driver === PGLITE) test(title, run, { timeout: timeoutMs });
    else postgresTest(gate, title, run, timeoutMs);
  }
}

/** Runs the call now: a statement builder is lazy until something calls `then`. */
export function go<T>(call: PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    call.then(resolve, reject);
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The error a promise rejected with, or `undefined` when it resolved. */
export function rejection(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** Whether the error is the refusal of a scope that has ended. */
export function finished(error: unknown): boolean {
  return (
    error instanceof OkmError &&
    error.kind === "driver" &&
    error.message.startsWith("The transaction has finished")
  );
}
