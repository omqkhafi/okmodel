/**
 * `testing()` keeps a named-statement marker the pool was opened with, and a
 * plain pool stays unnamed
 * (decision:testing-keeps-a-named-pool-and-okm2132-follows-scope).
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { fragment, raw, schema, table, t } from "../src/dialects/pg/index.js";
import { open } from "../src/adapters/pg/pglite.js";
import { record } from "../src/tooling/testing/record.js";
import { testing } from "../src/tooling/testing/index.js";

const notes = schema({
  tables: [table("notes", { id: t.text().primaryKey(), title: t.text() })],
});

test("record() keeps the named-statement marker on the wrapped pool", () => {
  const pool = fakePool();
  const marker = Symbol.for("okm.statements");
  const held = { feature: { "~feature": "named" }, report: () => Promise.resolve(undefined) };
  (pool as Record<symbol, unknown>)[marker] = held;
  const wrapped = record(pool);
  expect((wrapped.pool as Record<symbol, unknown>)[marker]).toBe(held);
});

test("a plain testing() client on PGlite prepares no named statements", async () => {
  const harness = await testing(open(), { schema: notes });
  try {
    const row = await harness.db.notes.insert({ id: "a", title: "basin" });
    await harness.expectQueries(1, () => harness.db.notes.one({ where: { id: row.id } }));
    const [count] = await raw(
      harness.db.notes,
      Count,
      "read",
      fragment`select count(*)::text as n from pg_prepared_statements`,
    );
    expect(count?.n).toBe("0");
  } finally {
    await harness.close();
  }
}, 60_000);

class Count {
  n = "";
}

function fakePool(): DriverPool {
  return {
    capabilities: { transactions: "none", stream: false, listen: false, cancel: false },
    execute: () => Promise.resolve({ rows: [], count: 0, notices: [] }),
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 0, idle: 0, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}
