/**
 * `until({ query, timeout, signal })` follows its signal for the whole wait.
 *
 * An abort rejects with kind `cancelled` at once, not at the timeout. Every exit
 * removes the listener it added. Each driver that can watch runs each case on a
 * real database: PGlite, postgres.js, node-postgres, and Bun.sql.
 */

import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { DRIVERS, driverRuns, withClient } from "../packages/harness/src/client-matrix.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);
const app = schema({ casing: "snake", tables: [orders] });

for (const driver of DRIVERS) {
  const run = (name: string, fn: () => Promise<void>, ms: number): void => {
    if (!driverRuns(driver)) test.skip(name, fn, ms);
    else if (driver === "PGlite") test(name, fn, ms);
    else postgresTest(gate, name, fn, ms);
  };

  run(
    `until: an abort during the wait rejects cancelled before the timeout (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        const started = Date.now();
        setTimeout(() => controller.abort(), 200);
        const error = await caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "5s",
            signal: controller.signal,
          }),
        );
        expect(error).toBeInstanceOf(OkmError);
        expect((error as OkmError).kind).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(2_000);
      });
    },
    15_000,
  );

  run(
    `until: a signal already aborted rejects cancelled and adds no listener (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        controller.abort();
        const error = await caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "5s",
            signal: controller.signal,
          }),
        );
        expect((error as OkmError).kind).toBe("cancelled");
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      });
    },
    15_000,
  );

  run(
    `until: an abort after the row was found changes nothing (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        await db.orders.insert({ id: 1, status: "paid" });
        const controller = new AbortController();
        const row = await db.orders.until({
          query: { where: { id: 1 } },
          timeout: "5s",
          signal: controller.signal,
        });
        expect(row).toMatchObject({ id: 1, status: "paid" });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
          unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        try {
          controller.abort();
          await sleep(50);
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
        expect(unhandled).toEqual([]);
        expect(row).toMatchObject({ id: 1, status: "paid" });
      });
    },
    15_000,
  );

  run(
    `until: a timeout still rejects timeout when the signal never aborts (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        const started = Date.now();
        const error = await caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "300ms",
            signal: controller.signal,
          }),
        );
        expect((error as OkmError).kind).toBe("timeout");
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      });
    },
    15_000,
  );

  run(
    `until: no abort listener is left after the row is found (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        await db.orders.insert({ id: 1, status: "paid" });
        const controller = new AbortController();
        await db.orders.until({
          query: { where: { id: 1 } },
          timeout: "5s",
          signal: controller.signal,
        });
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      });
    },
    15_000,
  );

  run(
    `until: no abort listener is left after a timeout (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        await caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "200ms",
            signal: controller.signal,
          }),
        );
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      });
    },
    15_000,
  );

  run(
    `until: no abort listener is left after an abort (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        const pending = caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "5s",
            signal: controller.signal,
          }),
        );
        await sleep(50);
        expect(getEventListeners(controller.signal, "abort").length).toBeGreaterThan(0);
        controller.abort();
        await pending;
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
      });
    },
    15_000,
  );

  run(
    `until: an abort from inside a watch handler rejects cancelled (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        const started = Date.now();
        const pending = caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "5s",
            signal: controller.signal,
          }),
        );
        await sleep(100);
        await using sibling = db.orders.watch({ maxLag: "1s" }, () => {
          controller.abort();
        });
        await sibling.run();
        const error = await pending;
        expect((error as OkmError).kind).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(2_000);
      });
    },
    15_000,
  );

  run(
    `until: an abort from inside a watch onError rejects cancelled (${driver})`,
    async () => {
      await withClient(driver, app, async (db) => {
        const controller = new AbortController();
        const started = Date.now();
        const pending = caught(
          db.orders.until({
            query: { where: { id: 1 } },
            timeout: "5s",
            signal: controller.signal,
          }),
        );
        await sleep(100);
        await using sibling = db.orders.watch(
          {
            maxLag: "1s",
            onError: () => {
              controller.abort();
            },
          },
          () => {
            throw new Error("boom");
          },
        );
        await sibling.run().catch(() => undefined);
        const error = await pending;
        expect((error as OkmError).kind).toBe("cancelled");
        expect(Date.now() - started).toBeLessThan(2_000);
      });
    },
    15_000,
  );
}

/**
 * Awaits `work` and returns what it rejected with.
 *
 * @param work - A promise that must reject
 */
async function caught(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

/**
 * Resolves after `ms`.
 *
 * @param ms - Delay
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
