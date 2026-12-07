/**
 * A dead idle pooled socket does not surface to the caller.
 *
 * Each driver runs with `max: 1`: warm the pool, terminate the one idle
 * backend, wait 200 ms so the driver sees the closed socket, then run an
 * autocommit write and a read. Both succeed on a fresh connection and the
 * write lands exactly once. A kill that races the send (no wait) is not pinned
 * here: a write can then fail as OKM1402 with the row not written.
 */

import { expect } from "bun:test";
import postgres from "postgres";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";

const notes = table("idle_notes", { id: t.integer().primaryKey(), title: t.text() });
const app = schema({ tables: [notes] });
const gate = await loadPostgresGate();

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  readonly idle_notes: {
    insert(row: { id: number; title: string }): PromiseLike<unknown>;
    find(options: { limit: number }): PromiseLike<unknown[]>;
  };
};

const DRIVERS: readonly { readonly name: string; readonly open: (url: string) => Db }[] = [
  {
    name: "postgres.js",
    open: (url) => connectPostgresjs(url, { schema: app, max: 1 }) as unknown as Db,
  },
  {
    name: "node-postgres",
    open: (url) => connectPg(url, { schema: app, max: 1 }) as unknown as Db,
  },
  {
    name: "bun.sql",
    open: (url) => connectBun(url, { schema: app, max: 1 }) as unknown as Db,
  },
];

/** Terminates every idle backend of the database and waits until each is gone. */
async function terminateIdle(admin: postgres.Sql): Promise<number> {
  const idle = await admin<{ pid: number }[]>`
    select pid from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid() and state = 'idle'`;
  for (const { pid } of idle) await admin`select pg_terminate_backend(${pid})`;
  const pids = idle.map((row) => row.pid);
  for (let attempt = 0; attempt < 100 && pids.length > 0; attempt += 1) {
    const left = await admin<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity where pid = any(${pids})`;
    if (left[0]?.n === 0) return pids.length;
    await Bun.sleep(20);
  }
  throw new Error("the terminated backend is still listed");
}

for (const driver of DRIVERS) {
  for (const order of ["write then read", "read then write"] as const) {
    postgresTest(
      gate,
      `${driver.name}: after the idle backend is terminated, ${order} succeeds on a new connection`,
      async () => {
        const database = await createIsolatedDatabase();
        const admin = postgres(database.url, { max: 1, onnotice: () => {} });
        let db: Db | undefined;
        try {
          for (const statement of renderCatalog(app.catalog, "public")) {
            await admin.unsafe(statement);
          }
          db = driver.open(database.url);
          await db.connected;
          await db.idle_notes.find({ limit: 1 });

          expect(await terminateIdle(admin), "one idle backend was the pool's").toBe(1);
          await Bun.sleep(200);

          const write = () => db!.idle_notes.insert({ id: 1, title: "after the kill" });
          const read = () => db!.idle_notes.find({ limit: 5 });
          if (order === "write then read") {
            await write();
            expect(await read()).toHaveLength(1);
          } else {
            await read();
            await write();
          }
          const rows = await admin<{ n: number }[]>`select count(*)::int as n from idle_notes`;
          expect(rows[0]?.n, "the write landed once").toBe(1);
        } finally {
          await db?.close().catch(() => undefined);
          await admin.end({ timeout: 5 });
          await database.close();
        }
      },
      60_000,
    );
  }
}
