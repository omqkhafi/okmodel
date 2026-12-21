/**
 * Per-call time and held-handle heap of a read, against one build.
 *
 *   node|bun packages/bench/src/call-site.mjs <dist dir> [--runs 15] [--ops 20000] [--held 10000]
 *
 * The pool is a stub, so the numbers are the client's own cost. Run it on a base
 * build and on this one, on Node and on Bun, and compare. Heap is
 * `process.memoryUsage().heapUsed` after a collection (never `heapStats()`).
 * Prints one JSON line: { ns (median per call), bytes (per held handle) }.
 */
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const dist = resolve(args[0] ?? "dist");
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : Number(args[at + 1]);
};
const RUNS = opt("runs", 15);
const OPS = opt("ops", 20000);
const HELD = opt("held", 10000);
const load = (file) => import(pathToFileURL(join(dist, file)).href);
const { connect } = await load("runtime/pg/postgresjs.js");
const { schema, table, t } = await load("dialects/pg/index.js");

const kv = table("kv", { id: t.id({ supplied: true }), body: t.text() });
const pool = {
  capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
  execute: (text) =>
    Promise.resolve({
      rows: text.includes('"kv"') ? [] : [["170000", "PostgreSQL 17"]],
      count: 0,
      notices: [],
    }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
};
const db = connect(pool, { schema: schema({ tables: [kv] }) });
const query = { limit: 1, orderBy: { id: "asc" } };
await db.kv.find(query);

const gc = () => (globalThis.Bun ? Bun.gc(true) : globalThis.gc?.());
const times = [];
for (let run = 0; run < RUNS + 3; run += 1) {
  const start = process.hrtime.bigint();
  for (let i = 0; i < OPS; i += 1) await db.kv.find(query);
  if (run >= 3) times.push(Number(process.hrtime.bigint() - start) / OPS);
}
times.sort((a, b) => a - b);

gc();
const before = process.memoryUsage().heapUsed;
const held = Array.from({ length: HELD }, () => db.kv.find(query));
gc();
const bytes = (process.memoryUsage().heapUsed - before) / HELD;
await Promise.all(held);
console.log(JSON.stringify({ ns: times[times.length >> 1], bytes: Math.round(bytes) }));
