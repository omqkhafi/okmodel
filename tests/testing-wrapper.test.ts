/** The pool `testing()` wraps to count statements passes on every member of the driver contract. */

import { expect, test } from "bun:test";

import type { DriverConnection, DriverPool } from "../src/contracts/driver.js";
import { open } from "../src/adapters/pg/pglite.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { From, watch } from "../src/runtime/pg/watch.js";
import { testing } from "../src/tooling/testing/index.js";
import { record } from "../src/tooling/testing/record.js";

const notes = schema({
  tables: [
    table(
      "notes",
      { id: t.integer().primaryKey(), title: t.text() },
      { watch: watch({ feed: { keep: "1d" } }) },
    ),
  ],
});

test("a named watch on a testing() client is pushed a write", async () => {
  const pool = await open();
  const harness = await testing(pool, { schema: notes });
  try {
    const seen: string[] = [];
    // Longer than the wait below, so only a delivery can bring the row in time.
    const sub = harness.db.notes.watch(
      "search",
      { from: From.start, maxLag: "30s" },
      { upsert: (row) => void seen.push(row.title) },
    );
    await sub.run();
    await harness.db.notes.insert({ id: 1, title: "basin" });
    const deadline = Date.now() + 3_000;
    while (seen.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(seen).toEqual(["basin"]);
    await sub.stop();
  } finally {
    await harness.close();
  }
}, 60_000);

/** An object whose every method records its name, and fails when called on anything else. */
function probe<T>(names: readonly string[], calls: string[], results: Partial<T> = {}): T {
  const inner: Record<string, unknown> = {};
  for (const name of names) {
    inner[name] = function (this: unknown): unknown {
      expect(this).toBe(inner);
      calls.push(name);
      const given = (results as Record<string, () => unknown>)[name];
      return given === undefined ? Promise.resolve([]) : given();
    };
  }
  return inner as T;
}

const CONNECTION = ["execute", "batch", "release", "cancel"] as const;
const POOL = [
  "execute",
  "batch",
  "reserve",
  "describe",
  "stream",
  "listen",
  "cancel",
  "outcome",
  "stats",
  "close",
] as const;

test("every pool and connection member reaches the inner object, and statements are logged", async () => {
  const calls: string[] = [];
  const connection = probe<DriverConnection>(CONNECTION, calls);
  const inner = probe<DriverPool>(POOL, calls, {
    reserve: () => Promise.resolve(connection),
  });
  const { pool, log } = record(inner);

  await pool.execute("select 1");
  await pool.batch([{ text: "select 2" }]);
  pool.stream!("select 3", ["a"]);
  await pool.describe!("select 4");
  await pool.listen!("channel", () => undefined);
  pool.cancel!();
  await pool.outcome!("7", 10);
  pool.stats();
  await pool.close();
  const held = await pool.reserve!();
  await held.execute("select 5");
  await held.batch([{ text: "select 6" }]);
  await held.release();
  held.cancel!();

  expect(calls.sort()).toEqual([...POOL, ...CONNECTION].sort());
  expect(log.map((item) => item.text)).toEqual([1, 2, 3, 5, 6].map((n) => `select ${String(n)}`));
  expect(log[2]!.params).toEqual(["a"]);
});

test("an optional member the inner pool has not stays absent", async () => {
  const connection = probe<DriverConnection>(["execute", "batch", "release"], []);
  const inner = probe<DriverPool>(["execute", "batch", "stats", "close", "reserve"], [], {
    reserve: () => Promise.resolve(connection),
  });
  const { pool } = record(inner);
  for (const name of ["describe", "stream", "listen", "cancel", "outcome"]) {
    expect(name in pool).toBe(false);
  }
  expect("cancel" in (await pool.reserve!())).toBe(false);
});
