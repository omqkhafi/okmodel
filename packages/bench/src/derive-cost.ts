/**
 * What deriving a client costs as the schema grows. No database.
 *
 * The pool answers nothing and no query runs, so the number is what `openClient`
 * does: `use()` on a schema with no hooks, the same with `guarded()`, whose handles
 * wrap every method, and `for()` on a column-tenancy schema.
 * `+ 1 table` reads one table handle from the client just derived, which is what a
 * request pays before its first query.
 *
 * Each cell is the median of `--runs` runs (default 15) of `--ops` derives
 * (default 5,000), in microseconds per derive.
 *
 *   bun ./packages/bench/src/derive-cost.ts [--runs 15] [--ops 5000] [--tables 5,30,80,200]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { guarded } from "../../../src/contracts/calls.js";
import type { DriverPool } from "../../../src/contracts/driver.js";
import { schema, t, table } from "../../../src/dialects/pg/index.js";
import { createClient } from "../../../src/runtime/client.js";
import { columnTenancy } from "../../../src/runtime/tenancy/index.js";

const args = new Map<string, string>();
for (let at = 2; at < process.argv.length; at += 2) {
  args.set(String(process.argv[at]).replace(/^--/, ""), String(process.argv[at + 1]));
}
const RUNS = Number(args.get("runs") ?? 15);
const OPS = Number(args.get("ops") ?? 5_000);
const SIZES = (args.get("tables") ?? "5,30,80,200").split(",").map(Number);

/** Never answers, so the server check stays pending and no work runs beside the timing. */
const idle = {
  capabilities: {},
  execute: () => new Promise(() => {}),
  batch: () => new Promise(() => {}),
  stats: () => ({}),
  close: () => Promise.resolve(),
} as unknown as DriverPool;

type Table = { readonly find: unknown };
type Client = Record<string, Table> & {
  use(feature: object): Client;
  for(scope: object): Client;
};

const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";
const feature = { "~feature": "bench", use: () => ({}) };
const guard = guarded(() => undefined);

function open(size: number, tenancy: boolean): Client {
  const tables = Array.from({ length: size }, (_, index) =>
    table(`t${String(index)}`, { id: t.text().primaryKey(), title: t.text() }),
  );
  const app = tenancy
    ? schema({ tenancy: columnTenancy({ key: "tenantId", type: "uuid" }), tables })
    : schema({ tables });
  return createClient(app, idle, {}) as unknown as Client;
}

let sink = 0;

function time(call: () => unknown): number {
  const once = (): number => {
    const started = performance.now();
    for (let index = 0; index < OPS; index += 1) {
      if (call() !== undefined) sink += 1;
    }
    return ((performance.now() - started) / OPS) * 1_000;
  };
  once();
  const samples = Array.from({ length: RUNS }, once).sort((left, right) => left - right);
  return Math.round((samples[Math.floor(samples.length / 2)] ?? 0) * 100) / 100;
}

const results: Record<string, Record<string, number>> = {};
for (const size of SIZES) {
  const plain = open(size, false);
  const tenant = open(size, true);
  const scope = { tenantId: TENANT };
  const row = {
    "use()": time(() => plain.use(feature)),
    "use() + 1 table": time(() => plain.use(feature).t0?.find),
    "use(guarded)": time(() => plain.use(guard)),
    "use(guarded) + 1 table": time(() => plain.use(guard).t0?.find),
    "for()": time(() => tenant.for(scope)),
    "for() + 1 table": time(() => tenant.for(scope).t0?.find),
  };
  results[`${String(size)} tables`] = row;
  console.error(String(size).padStart(3), "tables", JSON.stringify(row));
}
if (sink === 0) throw new Error("no derive ran");

const report = {
  bun: Bun.version,
  runs: RUNS,
  ops: OPS,
  unit: "microseconds per derive, median of runs, no query",
  results,
};
const out = join(import.meta.dir, "..", "results");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "derive-cost.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
process.exit(0);
