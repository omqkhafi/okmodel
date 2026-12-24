/**
 * `testing()` on PGlite prints a generated expression written with `okmodel/expr` before it
 * hashes the template key and applies the catalog.
 */

import { expect, setDefaultTimeout, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { testing } from "../src/tooling/testing/index.js";
import { pagesSchema, readsGeneratedValues } from "./testing-generated-fixtures.js";

setDefaultTimeout(60_000);

/** A real pool that also records the `create table` statements sent to it. */
async function watched(): Promise<{ readonly pool: DriverPool; readonly applied: string[] }> {
  const applied: string[] = [];
  const real = await open();
  const pool = new Proxy(real, {
    get(target, key) {
      if (key !== "execute") return Reflect.get(target, key) as unknown;
      return (...args: Parameters<DriverPool["execute"]>) => {
        if (/^\s*create table/i.test(args[0])) applied.push(args[0]);
        return target.execute(...args);
      };
    },
  });
  return { pool, applied };
}

// One test, because the template cache is the process's: the order of the calls is the point.
test("testing() applies generated columns written with helpers, and reuses the template", async () => {
  const app = pagesSchema();
  const applied: number[] = [];
  // The first call keeps nothing and the second keeps the dump, so the third applies nothing.
  // The last has its own schema() value: the key is the printed text, not the held slot.
  for (const source of [app, app, app, pagesSchema()]) {
    const watch = await watched();
    const harness = await testing(watch.pool, { schema: source });
    try {
      await readsGeneratedValues(harness.db);
      applied.push(watch.applied.length);
    } finally {
      await harness.close();
    }
  }
  expect(applied).toEqual([1, 1, 0, 0]);
});
