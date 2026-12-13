/**
 * A cancelled or timed-out `tx()` rejects while it waits for a connection.
 *
 * The body does not run, the insert does not commit, and the connection that
 * arrives later is released without BEGIN. The next transaction on that pool works.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const notes = table("held_notes", { id: t.text().primaryKey() });
const app = schema({ tables: [notes] });
const gate = await loadPostgresGate();

type Tx = {
  held_notes: {
    insert(row: { id: string }): Promise<unknown>;
  };
};

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  tx<R>(
    options: { signal?: AbortSignal; timeout?: number },
    run: (tx: Tx) => Promise<R>,
  ): Promise<R>;
};

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (url: string) => Db;
  readonly timeoutWaits: boolean;
}[] = [
  {
    name: "postgres.js",
    open: (url) => connectPostgres(url, { schema: app, max: 1 }) as unknown as Db,
    timeoutWaits: true,
  },
  {
    name: "node-postgres",
    open: (url) => connectPg(url, { schema: app, max: 1 }) as unknown as Db,
    timeoutWaits: true,
  },
  {
    name: "bun.sql",
    open: (url) => connectBun(url, { schema: app, max: 1 }) as unknown as Db,
    timeoutWaits: false,
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function caught(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => {
      throw new Error("expected the transaction to reject");
    },
    (error: unknown) => error,
  );
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: an abort while tx waits does not run the body`,
    async () => {
      if (
        driver.name === "bun.sql" &&
        (typeof Bun === "undefined" || typeof Bun.SQL !== "function")
      ) {
        throw new Error("Bun.sql runs only under Bun");
      }
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      const db = driver.open(database.url);
      let ran = false;
      try {
        await admin.unsafe("create table held_notes (id text primary key)");
        await db.connected;
        const holder = db.tx(async () => {
          await sleep(2_000);
        });
        await sleep(50);
        const ac = new AbortController();
        const started = Date.now();
        const second = db.tx({ signal: ac.signal }, async (tx) => {
          ran = true;
          await tx.held_notes.insert({ id: "late" });
        });
        setTimeout(() => ac.abort(), 80);
        const error = await caught(second);
        const elapsed = Date.now() - started;
        expect(error).toBeInstanceOf(OkmError);
        if (!(error instanceof OkmError)) return;
        expect(error.kind).toBe("cancelled");
        expect(error.code).toBe("cancelled");
        expect(elapsed).toBeLessThan(800);
        expect(ran).toBe(false);
        await holder;
        await sleep(100);
        expect(await backends(admin)).toBeLessThanOrEqual(1);
        const next = await Promise.race([
          db.tx(async () => "ok"),
          sleep(2_000).then(() => {
            throw new Error("the next transaction hung");
          }),
        ]);
        expect(next).toBe("ok");
        const rows = await admin<{ n: string }[]>`select count(*)::text as n from held_notes`;
        expect(rows[0]?.n).toBe("0");
      } finally {
        await db.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    20_000,
  );

  postgresTest(
    gate,
    `${driver.name}: an already-aborted signal never runs the body`,
    async () => {
      if (
        driver.name === "bun.sql" &&
        (typeof Bun === "undefined" || typeof Bun.SQL !== "function")
      ) {
        throw new Error("Bun.sql runs only under Bun");
      }
      const database = await createIsolatedDatabase();
      const db = driver.open(database.url);
      let ran = false;
      try {
        await db.connected;
        const ac = new AbortController();
        ac.abort();
        const started = Date.now();
        const error = await caught(
          db.tx({ signal: ac.signal }, async () => {
            ran = true;
            return "ran";
          }),
        );
        expect(error).toBeInstanceOf(OkmError);
        if (!(error instanceof OkmError)) return;
        expect(error.kind).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(500);
        expect(ran).toBe(false);
      } finally {
        await db.close();
        await database.close();
      }
    },
    20_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a timeout while tx waits does not run the body`,
    async () => {
      if (
        driver.name === "bun.sql" &&
        (typeof Bun === "undefined" || typeof Bun.SQL !== "function")
      ) {
        throw new Error("Bun.sql runs only under Bun");
      }
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      const db = driver.open(database.url);
      let ran = false;
      try {
        await admin.unsafe("create table held_notes (id text primary key)");
        await db.connected;
        const holder = db.tx(async () => {
          await sleep(2_000);
        });
        await sleep(50);
        const started = Date.now();
        const error = await caught(
          db.tx({ timeout: 200 }, async (tx) => {
            ran = true;
            await tx.held_notes.insert({ id: "late" });
          }),
        );
        const elapsed = Date.now() - started;
        expect(error).toBeInstanceOf(OkmError);
        if (!(error instanceof OkmError)) return;
        expect(elapsed).toBeLessThan(800);
        expect(ran).toBe(false);
        if (driver.timeoutWaits) {
          expect(error.kind).toBe("timeout");
          expect(error.code).toBe("timeout");
        } else {
          expect(error.code).toBe("OKM1111");
        }
        await holder;
        await sleep(100);
        const next = await Promise.race([
          db.tx(async () => "ok"),
          sleep(2_000).then(() => {
            throw new Error("the next transaction hung");
          }),
        ]);
        expect(next).toBe("ok");
        const rows = await admin<{ n: string }[]>`select count(*)::text as n from held_notes`;
        expect(rows[0]?.n).toBe("0");
      } finally {
        await db.close();
        await admin.end({ timeout: 5 });
        await database.close();
      }
    },
    20_000,
  );
}

/** Backends this pool opened. The admin client is excluded by its pid. */
async function backends(admin: ReturnType<typeof openPostgres>): Promise<number> {
  const rows = await admin<{ n: string }[]>`
    select count(*)::text as n
    from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid()
  `;
  return Number(rows[0]?.n ?? "0");
}
