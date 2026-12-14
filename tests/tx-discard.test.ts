/**
 * A wrapper around a reserved connection keeps the discard hook.
 *
 * `tx()` reads the hook and closes the connection when a stop lands with a
 * statement still in flight. A fresh object drops the symbol.
 */

import { expect, test } from "bun:test";

import { markDiscard } from "../src/adapters/pg/reserved.js";
import type { DriverConnection, DriverPool } from "../src/contracts/driver.js";
import { forwardDiscard } from "../src/runtime/discard.js";
import { record } from "../src/tooling/testing/record.js";
import { record as gateRecord } from "./gate-recorder.js";

const DISCARD = Symbol.for("okmodel.connection.discard");

function poolOver(connection: DriverConnection): DriverPool {
  return {
    capabilities: { transactions: "interactive", stream: false, listen: false, cancel: true },
    execute: () => Promise.resolve({ rows: [], count: 0, notices: [] }),
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
    reserve: () => Promise.resolve(connection),
  };
}

function hooked(): { readonly connection: DriverConnection; readonly closed: () => boolean } {
  let seen = false;
  const connection: DriverConnection = {
    execute: () => Promise.resolve({ rows: [], count: 0, notices: [] }),
    batch: () => Promise.resolve([]),
    release: () => Promise.resolve(),
  };
  markDiscard(connection, () => {
    seen = true;
  });
  return { connection, closed: () => seen };
}

test("forwardDiscard calls the inner hook", () => {
  const inner = hooked();
  const wrapper = forwardDiscard({ release: () => Promise.resolve() }, inner.connection);
  const close: unknown = Reflect.get(wrapper, DISCARD);
  expect(typeof close).toBe("function");
  (close as () => void).call(wrapper);
  expect(inner.closed()).toBe(true);
});

test("the test recorder and the gate recorder pass the discard hook through", async () => {
  for (const wrap of [record, gateRecord]) {
    const inner = hooked();
    const wrapped = wrap(poolOver(inner.connection)).pool;
    const connection = await wrapped.reserve!();
    const close: unknown = Reflect.get(connection, DISCARD);
    expect(typeof close).toBe("function");
    (close as () => void).call(connection);
    expect(inner.closed()).toBe(true);
  }
});
