/**
 * The hot path of the typed calls with the wire stubbed.
 *
 * One fresh process per sample. The pool answers from a constant, so the time
 * is the client: planning, binding, the call's own code, and decoding. It is
 * not the driver and not the server. A run is {@link CALLS} sequential calls
 * after a warm-up. The sample is the median of {@link RUNS} runs.
 */

import type { DriverPool, ExecuteResult } from "../../../src/contracts/driver.js";
import { importDist, median, type Loose } from "./first-call-probe.js";

/** The calls the table reports. `wire` is the stub itself, the floor under the rest. */
export const HOT_CALLS = [
  "wire",
  "one",
  "find",
  "count",
  "insert",
  "update",
  "delete",
  "tx",
] as const;

/** One of {@link HOT_CALLS}. */
export type HotCall = (typeof HOT_CALLS)[number];

const CALLS = 5_000;
const RUNS = 9;
const WARM = 2_000;

const ROW: ExecuteResult = { rows: [["1", "a", "1"]], count: 1, notices: [] };
const NONE: ExecuteResult = { rows: [], count: 1, notices: [] };
const VERSION: ExecuteResult = {
  rows: [["170000", "PostgreSQL 17 (stub)", null, "public"]],
  count: 1,
  notices: [],
};
const COUNT: ExecuteResult = { rows: [["1"]], count: 1, notices: [] };

/** A pool that answers from three constants, with no parsing per call. */
function constantPool(): DriverPool {
  const answer = (text: string): Promise<ExecuteResult> =>
    Promise.resolve(
      text.charCodeAt(0) === 115 /* s */
        ? text.includes("server_version_num")
          ? VERSION
          : text.includes("count(")
            ? COUNT
            : ROW
        : text.includes(" returning ")
          ? ROW
          : NONE,
    );
  const connection = {
    execute: answer,
    batch: () => Promise.resolve([]),
    release: () => Promise.resolve(),
  };
  return {
    capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
    execute: answer,
    batch: () => Promise.resolve([]),
    reserve: () => Promise.resolve(connection),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}

/**
 * Times one call in this process and prints one JSON line.
 *
 * @param call - Which call to time
 */
export async function hotChild(call: HotCall): Promise<void> {
  const { connect } = (await importDist("runtime/pg/pglite")) as Loose;
  const { schema, table, t } = (await importDist("dialects/pg/index")) as Loose;
  const items = table("items", { id: t.integer().primaryKey(), name: t.text(), qty: t.integer() });
  const pool = constantPool();
  const db = (await connect(pool, { schema: schema({ tables: [items] }) })) as Loose;
  await db.connected;
  const calls: Record<HotCall, () => Promise<unknown>> = {
    wire: () => pool.execute('select t."id", t."name", t."qty" from "items" t limit $1'),
    one: () => db.items.one({ where: { id: 1 } }),
    find: () => db.items.find({ where: { qty: 1 }, limit: 20 }),
    count: () => db.items.count(),
    insert: () => db.items.insert({ id: 1, name: "a", qty: 1 }),
    update: () => db.items.update({ where: { id: 1 }, set: { name: "b" } }),
    delete: () => db.items.delete({ where: { id: 1 } }),
    tx: () => db.tx((tx: Loose) => tx.items.one({ where: { id: 1 } })),
  };
  const run = calls[call];
  for (let i = 0; i < WARM; i += 1) await run();
  const wall: number[] = [];
  const cpu: number[] = [];
  for (let r = 0; r < RUNS; r += 1) {
    const usage = process.cpuUsage();
    const started = performance.now();
    for (let i = 0; i < CALLS; i += 1) await run();
    wall.push(((performance.now() - started) * 1000) / CALLS);
    const used = process.cpuUsage(usage);
    cpu.push((used.user + used.system) / CALLS);
  }
  await db.close();
  console.log(JSON.stringify({ us: median(wall), cpuUs: median(cpu) }));
}
