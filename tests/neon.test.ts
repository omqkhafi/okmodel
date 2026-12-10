import { Neon } from "../src/adapters/pg/neon.js";
/**
 * Neon adapter shape.
 *
 * These cases do not open a socket. Live Neon cases are in `neon-live.test.ts`
 * and skip when the credentials are unset.
 */

import { expect, test } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";

import { OkmError } from "../src/contracts/error.js";
import { DriverError } from "../src/adapters/error.js";
import { open } from "../src/adapters/pg/neon.js";
import { httpCapabilities, capabilities } from "../src/runtime/pg/neon.js";

test("websocket mode is interactive and does not claim session features", () => {
  expect(capabilities).toEqual({
    transactions: "interactive",
    stream: false,
    listen: false,
    cancel: false,
  });
});

test("http mode is batch and has no interactive transaction", async () => {
  expect(httpCapabilities).toEqual({
    transactions: "batch",
    stream: false,
    listen: false,
    cancel: false,
  });
  const pool = await open({ url: "postgres://localhost/okm", transport: Neon.http });
  expect("reserve" in pool).toBe(false);
  expect("listen" in pool).toBe(false);
  expect("stream" in pool).toBe(false);
  const error = await failure(pool.execute("select 1", undefined, { timeout: 5 }));
  expect(error).toBeInstanceOf(OkmError);
  if (error instanceof OkmError) expect(error.code).toBe("OKM1111");
  await pool.close();
  const closed = await failure(pool.execute("select 1"));
  // The adapter fails a closed pool like every other driver. The client maps it to OKM1805.
  expect(closed).toBeInstanceOf(DriverError);
  if (closed instanceof DriverError) expect(closed.sqlstate).toBe("08006");
});

test("an http cell that is not wire text is an error, not null", async () => {
  const saved = neonConfig.fetchFunction;
  const result = {
    command: "SELECT",
    rowCount: 1,
    rows: [[{ day: 1 }]],
    fields: [{ name: "d", dataTypeID: 1082 }],
  };
  neonConfig.fetchFunction = (_url: string, init: { body: string }) =>
    Promise.resolve(
      Response.json(init.body.includes('"queries"') ? { results: [result] } : result),
    );
  try {
    const pool = await open({ url: "postgres://okm:okm@localhost/okm", transport: Neon.http });
    for (const call of [pool.execute("select 1"), pool.batch([{ text: "select 1" }])]) {
      const error = await failure(call);
      expect(error).toBeInstanceOf(OkmError);
      if (error instanceof OkmError) {
        expect([error.kind, error.retryable]).toEqual(["driver", false]);
        expect(error.message).toContain("[object Object]");
      }
    }
    await pool.close();
  } finally {
    neonConfig.fetchFunction = saved;
  }
});

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}
