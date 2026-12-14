/**
 * One lane of the stopped-transaction race on a wrapped connection.
 *
 * Parent: tests/tx-stopped-wrapped-pg.test.ts.
 * Args: <driver> <tries>
 *
 * Same window as tests/tx-stopped-leaves-nothing.worker.ts: a pool of one, a
 * holder that sleeps 300 ms, and an abort scheduled as the waiting `tx()`
 * takes the connection. The first signal-bearing call loads the watch module.
 *
 * `topology` and `recorder` wrap the reserved connection. The wrapper must
 * still carry the discard hook, and a rejected call must leave no row.
 *
 * PGlite, Neon HTTP, Neon WebSocket, and `db.with()` are not lanes. PGlite
 * refuses an aborted watch before the statement, and `pg_sleep` blocks the
 * process, so the abort cannot land in the import window. Neon HTTP has no
 * interactive `tx()`. Neon WebSocket strips the signal before the call, so
 * there is no watch import and the statement stays inside the transaction.
 * `db.with()` returns the inner connection from `reserve`, so the hook is
 * already on it.
 */

import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { topology } from "../src/runtime/pg/topology.js";
import { record } from "../src/tooling/testing/record.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const notes = table("held_notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });
const DISCARD = Symbol.for("okmodel.connection.discard");

type Tx = { held_notes: { insert(row: { id: string }): Promise<unknown> } };
type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  tx<R>(options: { signal?: AbortSignal }, run: (tx: Tx) => Promise<R>): Promise<R>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openDriver(name: string, url: string): Promise<{ pool: DriverPool; db: Db }> {
  if (name === "topology") {
    const db = (await connectPostgresJs(
      topology({ primary: url, replicas: [], routing: { probe: 60_000 } }),
      { schema: app, max: 1 },
    )) as unknown as Db & Record<symbol, () => { pool: DriverPool }>;
    return { db, pool: db[Symbol.for("okm.listen")]!().pool };
  }
  if (name === "recorder") {
    const pool = record(openPostgresJs({ url, max: 1 })).pool;
    return { pool, db: connectPostgresJs(pool, { schema: app }) as unknown as Db };
  }
  throw new Error(`unknown driver ${name}`);
}

const driver = process.argv[2] ?? "";
const tries = Number(process.argv[3] ?? "0");
if ((driver !== "topology" && driver !== "recorder") || !(tries > 0)) {
  console.error("usage: tx-stopped-wrapped.worker.ts <topology|recorder> <tries>");
  process.exit(2);
}

const database = await createIsolatedDatabase();
const admin = openPostgres(database.url);
const { pool, db } = await openDriver(driver, database.url);
let rejected = 0;
let leaked = 0;
const kinds = new Set<string>();
try {
  await admin.unsafe("create table held_notes (id text primary key)");
  await db.connected;
  const held = await pool.reserve!();
  const discard = typeof Reflect.get(held, DISCARD) === "function";
  await held.release();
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
      discard,
      kinds: [...kinds],
      next,
      clean:
        stats.size === fresh.size &&
        stats.idle === fresh.idle &&
        stats.inflight === 0 &&
        stats.waiting === 0,
    }),
  );
} finally {
  await db.close();
  await admin.end({ timeout: 5 });
  await database.close();
}
