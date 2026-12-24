/**
 * Statements on one connection reject in the order the driver rejected them.
 *
 * The error path of each adapter loads lazily. Bun can run the callbacks of two `import()` calls
 * of one module out of order, and `tx()` throws the first failure it hears, so an adapter that
 * imported once per failure could report "current transaction is aborted" instead of the error
 * that aborted it.
 */

import { expect, test } from "bun:test";

import { runCall } from "../src/adapters/pg/call.js";
import { checkout } from "../src/adapters/pg/nodepostgres-extra.js";
import { noticeBuffer, WireSession, type WireQuery } from "../src/adapters/pg/session.js";
import { PgSession } from "../src/adapters/pg/postgresjs.js";

const COUNT = 20;
const sent = Array.from({ length: COUNT }, (_, index) => index);

/** Settles every query and returns the indexes in the order their rejections arrived. */
async function arrival(query: (index: number) => Promise<unknown>): Promise<number[]> {
  const order: number[] = [];
  const settled: Promise<void>[] = [];
  for (const index of sent) {
    settled.push(
      query(index).then(
        () => undefined,
        () => void order.push(index),
      ),
    );
    // A later turn, as a second error read from the socket is.
    await new Promise((resume) => setImmediate(resume));
  }
  await Promise.all(settled);
  return order;
}

const refused = (): Promise<never> => Promise.reject(new Error("refused"));

test("a wire session rejects in driver order", async () => {
  const session = new WireSession(
    refused as () => WireQuery,
    noticeBuffer(),
    () => false,
    false,
    () => undefined,
    () => undefined,
  );
  expect(await arrival(() => session.query("select 1", [], undefined))).toEqual(sent);
});

test("a postgres.js session rejects in driver order", async () => {
  const pending = (): unknown => {
    const rejected = refused();
    const chain = () => rejected;
    return Object.assign(rejected, { values: chain, parsers: chain, transform: chain });
  };
  const session = new PgSession(
    { unsafe: pending } as never,
    { reserved: 0, busy: 0, reservedBusy: 0, waiting: 0 },
    "reserved",
    new Set(),
    () => false,
    undefined,
    { start: () => 0, since: () => [], push: () => undefined } as never,
    undefined,
  );
  expect(await arrival(() => session.query("select 1", undefined, undefined))).toEqual(sent);
});

test("statements with a timeout are sent in call order", async () => {
  const order: number[] = [];
  const calls: Promise<unknown>[] = [];
  for (const index of sent) {
    calls.push(runCall(false, { timeout: 60_000 }, () => Promise.resolve(void order.push(index))));
    await new Promise((resume) => setImmediate(resume));
  }
  await Promise.all(calls);
  expect(order).toEqual(sent);
});

test("batches on one connection are sent in call order", async () => {
  const order: string[] = [];
  const client = {
    query: ({ text }: { text: string }) => {
      if (text.startsWith("select")) order.push(text);
      return Promise.resolve({ rows: [], fields: [], rowCount: 0 });
    },
    on: () => undefined,
    removeListener: () => undefined,
    release: () => undefined,
  };
  const connection = await checkout({
    pool: { connect: () => Promise.resolve(client) },
    acquireMs: undefined,
    counters: { reserved: 0, busy: 0, reservedBusy: 0, waiting: 0 },
    notices: noticeBuffer(),
    names: undefined,
    isClosed: () => false,
    searchPath: undefined,
  } as never);
  const batches: Promise<unknown>[] = [];
  for (const index of sent) {
    batches.push(connection.batch([{ text: `select ${index}` }]));
    await new Promise((resume) => setImmediate(resume));
  }
  await Promise.all(batches);
  expect(order).toEqual(sent.map((index) => `select ${index}`));
});
