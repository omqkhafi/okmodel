/**
 * `testing()` creates, uses, and drops a table in the schema its `namespace` names, on PGlite.
 * The same scenarios run on PostgreSQL in `testing-namespace-pg.test.ts`.
 */

import { expect, setDefaultTimeout, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { keptScenario, plainScenario, signedScenario } from "./testing-namespace-fixtures.js";

setDefaultTimeout(120_000);

/**
 * One database for one scenario, read again after the harness closed its client. PGlite keeps a
 * memory database only while its pool is open, so `close` is held back until the end.
 */
async function held(
  run: (opener: () => Promise<DriverPool>) => Promise<void>,
  applied: string[] = [],
): Promise<void> {
  const real = await open();
  const pool = new Proxy(real, {
    get(target, key) {
      if (key === "close") return () => Promise.resolve();
      if (key !== "execute") return Reflect.get(target, key) as unknown;
      return (...args: Parameters<DriverPool["execute"]>) => {
        if (args[0].startsWith("create table")) applied.push(args[0]);
        return target.execute(...args);
      };
    },
  });
  try {
    await run(() => Promise.resolve(pool));
  } finally {
    await real.close();
  }
}

// First in the file: the first build keeps nothing, the second publishes, the third copies.
test("three harnesses in a row: keys, series, updatedAt, a trigger, factories", async () => {
  const creates: number[] = [];
  for (let run = 0; run < 3; run += 1) {
    const applied: string[] = [];
    await held(plainScenario, applied);
    creates.push(applied.length);
  }
  expect(creates.map((count) => count > 0)).toEqual([true, true, false]);
});

test("signed rlsTenancy: a second tenant sees nothing and isolation() passes", () =>
  held(signedScenario));

test("close() and a failed apply leave what they did not make", async () => {
  const pool = await open();
  await keptScenario(() => Promise.resolve(pool));
});
