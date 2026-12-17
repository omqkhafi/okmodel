/**
 * One process with `prepared: named()` and four connections behind PgBouncer 1.22 in transaction
 * mode, on every adapter that names.
 *
 * With `max_prepared_statements` 0 the pooler does not track statements, so two of the process's
 * own connections can meet on one server connection: a name that is already there is `42P05`, and
 * a name that is not is `26000`. Every call still answers right: the refused call runs again
 * unnamed, the breaker opens, one warning prints, and later calls (inside `tx()` too) run unnamed.
 * A statement a refusal aborts inside a transaction cannot run again, so a transaction that was in
 * flight when the breaker opened fails with the first error; none fails after.
 *
 * With `max_prepared_statements` 200 the pooler tracks names: nothing falls back and statements
 * stay named.
 *
 * Needs Docker for PgBouncer. `bun run db:up`, then
 * `REQUIRE_DOCKER=1 bun test tests/named-pooler-pg.test.ts`.
 */

import { expect, spyOn } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { named } from "../src/runtime/pg/named.js";
import { startNeonLocal } from "../packages/harness/src/neon-local.js";
import { startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";

const gate = await loadPostgresGate();

const COLUMNS = 6;
const names = Array.from({ length: COLUMNS }, (_, index) => `c${String(index)}`);
const wide = table("wide", {
  id: t.text().primaryKey(),
  ...Object.fromEntries(names.map((name) => [name, t.text()])),
});
const app = schema({ casing: "snake", tables: [wide] });

type Db = {
  wide: {
    one(query: { where: { id: string }; select: object }): Promise<Record<string, string> | null>;
  };
  tx<T>(run: (tx: Db) => Promise<T>): Promise<T>;
  statements(): Promise<{
    readonly breaker: string;
    readonly routed: { readonly named: number; readonly fallback: number };
    readonly unnamedBecause: Readonly<Record<string, number>>;
  }>;
  close(): Promise<void>;
};

/** Reads columns `mask` selects, and checks the row. A wrong or missing row is a failure. */
async function readMask(db: Db, mask: number): Promise<string | undefined> {
  const picked = names.filter((_, bit) => (mask >> bit) & 1);
  const want = Object.fromEntries(picked.map((name) => [name, `v${name.slice(1)}`]));
  const row = await db.wide.one({
    where: { id: "a" },
    select: Object.fromEntries(picked.map((name) => [name, true])),
  });
  return JSON.stringify(row) === JSON.stringify(want) ? undefined : `wrong row for ${String(mask)}`;
}

/** `count` single calls over 15 shapes on four lanes. Returns the failures. */
async function calls(db: Db, count: number): Promise<string[]> {
  const failures: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < count) {
        const mask = (next++ % 15) + 1;
        try {
          const wrong = await readMask(db, mask);
          if (wrong !== undefined) failures.push(wrong);
        } catch (error) {
          failures.push(String((error as Error).message).slice(0, 100));
        }
      }
    }),
  );
  return failures;
}

/** `count` transactions of two named reads each on four lanes. Returns the failures. */
async function transactions(db: Db, count: number): Promise<string[]> {
  const failures: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < count) {
        const mask = (next++ % 15) + 1;
        try {
          await db.tx(async (tx) => {
            const first = await readMask(tx, mask);
            const second = await readMask(tx, (mask % 15) + 1);
            if (first !== undefined || second !== undefined) failures.push("wrong row in tx");
          });
        } catch (error) {
          failures.push(String((error as Error).message).slice(0, 100));
        }
      }
    }),
  );
  return failures;
}

async function connectFor(
  adapter: string,
  url: string,
): Promise<{ db: Db; stop(): Promise<void> }> {
  const local = adapter === "neon" ? startNeonLocal(url) : undefined;
  const { connect } = (await import(`../src/runtime/pg/${adapter}.js`)) as { connect: unknown };
  const db = (await (connect as (url: string, options: object) => unknown)(local?.url ?? url, {
    schema: app,
    max: 4,
    prepared: named({ max: 4 }),
  })) as Db;
  return {
    db,
    async stop() {
      await db.close();
      await local?.close();
    },
  };
}

async function behind<T>(
  maxPrepared: number,
  port: number,
  body: (url: string) => Promise<T>,
): Promise<T> {
  const database = await createIsolatedDatabase();
  const admin = openAdmin(database.url);
  const pooler = await startPgbouncer("1.22", maxPrepared, port, database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe(
      `insert into wide (id, ${names.join(", ")}) values ('a', ${names.map((_, i) => `'v${String(i)}'`).join(", ")})`,
    );
    return await body(pooler.url);
  } finally {
    await pooler.stop();
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

const ADAPTERS = [
  ["pg", 65061],
  ["neon", 65062],
  ["postgresjs", 65063],
  ["bun", 65064],
] as const;

for (const [adapter, port] of ADAPTERS) {
  postgresTest(
    gate,
    `${adapter}: behind PgBouncer with max_prepared_statements 0 every call answers, one warning prints, and naming turns off`,
    async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await behind(0, port, async (url) => {
          const client = await connectFor(adapter, url);
          try {
            const failures: string[] = [];
            const aborted: string[] = [];
            let report = await client.db.statements();
            // A refusal needs two connections to meet on one server connection.
            for (let round = 0; round < 6 && report.breaker === "closed"; round += 1) {
              failures.push(...(await calls(client.db, 450)));
              aborted.push(...(await transactions(client.db, 60)));
              report = await client.db.statements();
            }
            // A call outside a transaction always answers. A transaction the server aborted on
            // a refused name cannot run it again: only those in flight when the breaker opened.
            expect(failures).toEqual([]);
            expect(aborted.length).toBeLessThanOrEqual(8);
            for (const message of aborted) expect(message).toMatch(/already exists|does not exist/);
            expect(report.breaker).not.toBe("closed");
            expect(report.routed.fallback + aborted.length).toBeGreaterThan(0);
            // Naming is off: calls, and transactions, answer every time.
            expect(await calls(client.db, 450)).toEqual([]);
            expect(await transactions(client.db, 60)).toEqual([]);
            const lines = warn.mock.calls
              .map((call) => String(call[0]))
              .filter((line) => line.includes("named statements are off"));
            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain("max_prepared_statements");
            expect((await client.db.statements()).unnamedBecause.breaker).toBeGreaterThan(0);
          } finally {
            await client.stop();
          }
        });
      } finally {
        warn.mockRestore();
      }
    },
    180_000,
  );

  postgresTest(
    gate,
    `${adapter}: behind PgBouncer with max_prepared_statements 200 nothing falls back and statements stay named`,
    async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await behind(200, port + 100, async (url) => {
          const client = await connectFor(adapter, url);
          try {
            expect(await calls(client.db, 450)).toEqual([]);
            expect(await transactions(client.db, 40)).toEqual([]);
            const report = await client.db.statements();
            expect(report.breaker).toBe("closed");
            expect(report.routed.fallback).toBe(0);
            expect(report.routed.named).toBeGreaterThan(0);
            expect(warn.mock.calls.filter((call) => String(call[0]).includes("okmodel:"))).toEqual(
              [],
            );
          } finally {
            await client.stop();
          }
        });
      } finally {
        warn.mockRestore();
      }
    },
    180_000,
  );
}
