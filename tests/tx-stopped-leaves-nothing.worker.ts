/**
 * One lane of the stopped-transaction race, in a process of its own.
 *
 * Parent: tests/tx-stopped-leaves-nothing-pg.test.ts.
 * Args: <driver> <tries>
 *
 * A pool of one connection. A holder `tx()` sleeps 300 ms. 20 ms later a second `tx()` with a
 * `signal` starts and waits for the connection. The abort is scheduled when the holder resolves,
 * so it lands as the waiting call gets the connection. After the call settles the lane waits 150 ms
 * and counts the row from a second connection. A rejected call must leave no row.
 *
 * A fresh process starts cold: the first call with a `signal` loads the watch module. That load is
 * the window the abort used to land in, so each lane runs in its own process.
 */

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const notes = table("held_notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });

type Tx = { held_notes: { insert(row: { id: string }): Promise<unknown> } };
type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  tx<R>(options: { signal?: AbortSignal }, run: (tx: Tx) => Promise<R>): Promise<R>;
};

const DRIVERS: Record<string, (url: string) => { pool: DriverPool; db: Db }> = {
  "postgres.js": (url) => {
    const pool = openPostgresJs({ url, max: 1 });
    return { pool, db: connectPostgresJs(pool, { schema: app }) as unknown as Db };
  },
  "node-postgres": (url) => {
    const pool = openPg({ url, max: 1 });
    return { pool, db: connectPg(pool, { schema: app }) as unknown as Db };
  },
  "bun.sql": (url) => {
    const pool = openBun({ url, max: 1 });
    return { pool, db: connectBun(pool, { schema: app }) as unknown as Db };
  },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const driver = process.argv[2] ?? "";
const tries = Number(process.argv[3] ?? "0");
const open = DRIVERS[driver];
if (open === undefined || !(tries > 0)) {
  console.error(
    "usage: tx-stopped-leaves-nothing.worker.ts <postgres.js|node-postgres|bun.sql> <tries>",
  );
  process.exit(2);
}

const database = await createIsolatedDatabase();
const admin = openPostgres(database.url);
const { pool, db } = open(database.url);
let rejected = 0;
let leaked = 0;
const kinds = new Set<string>();
try {
  await admin.unsafe("create table held_notes (id text primary key)");
  await db.connected;
  const fresh = pool.stats();
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const note = `n${String(attempt)}`;
    const holder = db.tx(async () => {
      await sleep(300);
    });
    await sleep(20);
    const controller = new AbortController();
    void holder.then(() => setTimeout(() => controller.abort(), 0));
    const outcome = await db
      .tx({ signal: controller.signal }, async (tx) => {
        await tx.held_notes.insert({ id: note });
      })
      .then(
        () => "resolved",
        (error: unknown) => String(Reflect.get(Object(error), "kind")),
      );
    await holder;
    await sleep(150);
    const rows = await admin<
      { n: string }[]
    >`select count(*)::text as n from held_notes where id = ${note}`;
    const seen = rows[0]?.n === "1";
    kinds.add(outcome);
    if (outcome !== "resolved") {
      rejected += 1;
      if (seen) leaked += 1;
    } else if (!seen) {
      leaked += 1;
    }
  }
  const next = await db.tx(async () => "ok");
  const stats = pool.stats();
  console.log(
    JSON.stringify({
      driver,
      tries,
      rejected,
      leaked,
      kinds: [...kinds],
      next,
      clean:
        stats.size === fresh.size &&
        stats.idle === fresh.idle &&
        stats.inflight === 0 &&
        stats.waiting === 0,
      stats,
      fresh,
    }),
  );
} finally {
  await db.close();
  await admin.end({ timeout: 5 });
  await database.close();
}
