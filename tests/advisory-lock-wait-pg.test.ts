/**
 * `tx.advisoryLock(key, { wait })` on a real Postgres, on every driver.
 *
 * `Wait.skip` uses `pg_try_advisory_xact_lock` and answers whether the lock was taken.
 * `Wait.nowait` fails at once with kind `lock_timeout`, the kind `find` gets from `NOWAIT`.
 * Without `wait` the call waits and resolves `undefined`, as before.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";
import { Wait } from "../src/runtime/pg/lock.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const jobs = table("lock_wait_jobs", { id: t.text().primaryKey() });
const app = schema({ casing: "snake", tables: [jobs] });
const gate = await loadPostgresGate();

type Tx = {
  advisoryLock(key: string | number | bigint, options?: object): Promise<unknown>;
};
type Db = {
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const DRIVERS: readonly { readonly name: string; readonly open: () => Db }[] = [
  {
    name: "postgres.js",
    open: () => connectPostgresjs(primaryUrl(), { schema: app, max: 4 }) as unknown as Db,
  },
  {
    name: "node-postgres",
    open: () => connectPg(primaryUrl(), { schema: app, max: 4 }) as unknown as Db,
  },
  {
    name: "bun.sql",
    open: () => connectBun(primaryUrl(), { schema: app, max: 4 }) as unknown as Db,
  },
];

/** A key no other test file takes. */
const KEYS: readonly (string | number | bigint)[] = [
  "okm:advisory-wait:text",
  6_204_001,
  6_204_002n,
  -(2n ** 63n),
];

/** Runs `inside` while another transaction holds `key`, then releases it. */
async function holding<T>(
  db: Db,
  key: string | number | bigint,
  inside: () => Promise<T>,
): Promise<T> {
  let release: () => void = () => undefined;
  let taken: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const ready = new Promise<void>((resolve) => (taken = resolve));
  const holder = db.tx(async (tx) => {
    await tx.advisoryLock(key);
    taken();
    await held;
  });
  await ready;
  try {
    return await inside();
  } finally {
    release();
    await holder;
  }
}

async function failure(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the call to fail");
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: Wait.skip answers true for a free key and false for a held one`,
    async () => {
      const db = driver.open();
      try {
        for (const key of KEYS) {
          const free = await db.tx((tx) => tx.advisoryLock(key, { wait: Wait.skip }));
          expect(free, String(key)).toBe(true);
          await holding(db, key, async () => {
            const started = performance.now();
            const busy = await db.tx((tx) => tx.advisoryLock(key, { wait: Wait.skip }));
            expect(busy, String(key)).toBe(false);
            // It did not wait for the holder, which keeps the lock until `release()`.
            expect(performance.now() - started).toBeLessThan(2_000);
          });
          // The holder committed, so the key is free again.
          expect(await db.tx((tx) => tx.advisoryLock(key, { wait: Wait.skip }))).toBe(true);
        }
      } finally {
        await db.close();
      }
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a skipped lock is taken inside the transaction and kept until it ends`,
    async () => {
      const db = driver.open();
      try {
        const key = "okm:advisory-wait:kept";
        await db.tx(async (tx) => {
          expect(await tx.advisoryLock(key, { wait: Wait.skip })).toBe(true);
          // The same transaction asks again: it already holds the lock.
          expect(await tx.advisoryLock(key, { wait: Wait.skip })).toBe(true);
          const rival = await db.tx((other) => other.advisoryLock(key, { wait: Wait.skip }));
          expect(rival).toBe(false);
        });
        expect(await db.tx((tx) => tx.advisoryLock(key, { wait: Wait.skip }))).toBe(true);
      } finally {
        await db.close();
      }
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: Wait.nowait fails at once with kind lock_timeout when the key is held`,
    async () => {
      const db = driver.open();
      try {
        for (const key of KEYS) {
          // Free: it resolves with nothing, as a plain advisoryLock does.
          expect(await db.tx((tx) => tx.advisoryLock(key, { wait: Wait.nowait }))).toBeUndefined();
          await holding(db, key, async () => {
            const started = performance.now();
            const error = await failure(() =>
              db.tx((tx) => tx.advisoryLock(key, { wait: Wait.nowait })),
            );
            expect(error.kind, String(key)).toBe("lock_timeout");
            expect(error.message).toContain("The lock was busy.");
            expect(performance.now() - started).toBeLessThan(2_000);
          });
        }
      } finally {
        await db.close();
      }
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: without wait the call still waits, resolves nothing, and honours timeout`,
    async () => {
      const db = driver.open();
      try {
        const key = "okm:advisory-wait:plain";
        expect(await db.tx((tx) => tx.advisoryLock(key))).toBeUndefined();
        await holding(db, key, async () => {
          const error = await failure(() => db.tx((tx) => tx.advisoryLock(key, { timeout: 300 })));
          // Bun.sql cannot cancel a statement, so it refuses `timeout` (OKM1111) on every call.
          expect(error.kind).toBe(driver.name === "bun.sql" ? "invalid" : "timeout");
        });
      } finally {
        await db.close();
      }
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: wait is a closed option and the key check is the one it always was`,
    async () => {
      const db = driver.open();
      try {
        const key = "okm:advisory-wait:closed";
        const text = await failure(() => db.tx((tx) => tx.advisoryLock(key, { wait: "skip" })));
        expect(text.code).toBe("OKM1120");
        expect(text.message).toContain("advisoryLock()");
        expect(text.fix.summary).toContain('Pass Wait.nowait or Wait.skip from "okmodel/pg/lock".');
        const extra = await failure(() =>
          db.tx((tx) => tx.advisoryLock(key, { wait: Wait.skip, zzz: 1 })),
        );
        expect(extra.code).toBe("OKM1120");
        expect(extra.fix.summary).toContain("Accepted options: signal, timeout, route, wait.");
        for (const bad of [2n ** 63n, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          const range = await failure(() =>
            db.tx((tx) => tx.advisoryLock(bad, { wait: Wait.skip })),
          );
          expect(range.code, String(bad)).toBe("OKM1121");
        }
      } finally {
        await db.close();
      }
    },
    60_000,
  );
}
