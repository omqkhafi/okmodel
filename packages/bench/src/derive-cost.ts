/**
 * What deriving a client costs, with no wire and no database.
 *
 * A derived client (`for()`, `with()`, `use()`, `tx()`) is a new `openClient` over the same
 * pool. The pool here answers the connect check and nothing else, so the number is OKModel's own
 * work. Each row is a tenant schema of N tables (plain, or each with the `archivable()` trait, whose
 * hook runs per handle) and prints microseconds per call, the median of `--runs`
 * runs (default 10) of `--ops` calls (default 2,000), for:
 *
 * - `derive`: `db.for({ tenantId })`, nothing read from the result
 * - `derive + 1`: the same, then one table handle read from it
 * - `with().for()`: `db.with({ kind }).for({ tenantId })` on a client with `sessionSettings`, what a
 *   server does once per request
 * - `root`: `createClient` over the same schema
 *
 *   bun ./packages/bench/src/derive-cost.ts [--runs 10] [--ops 2000] [--tables 5,30,80,200]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { POSTGRESJS_CAPABILITIES } from "../../../src/adapters/capabilities.js";
import type { DriverPool, ExecuteResult } from "../../../src/contracts/driver.js";
import { schema, t, table } from "../../../src/dialects/pg/index.js";
import { createClient } from "../../../src/runtime/client.js";
import { sessionSettings } from "../../../src/runtime/session/index.js";
import { archivable } from "../../../src/runtime/traits/index.js";
import { columnTenancy } from "../../../src/runtime/tenancy/index.js";

const args = new Map<string, string>();
for (let at = 2; at < process.argv.length; at += 2) {
  args.set(String(process.argv[at]).replace(/^--/, ""), String(process.argv[at + 1]));
}
const RUNS = Number(args.get("runs") ?? 10);
const OPS = Number(args.get("ops") ?? 2_000);
const SIZES = (args.get("tables") ?? "5,30,80,200").split(",").map(Number);

const VERSION: ExecuteResult = {
  rows: [["170000", "PostgreSQL 17.0", null]],
  count: 1,
  notices: [],
};
const pool: DriverPool = {
  capabilities: POSTGRESJS_CAPABILITIES,
  execute: () => Promise.resolve(VERSION),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
};

type Db = { for(scope: object): Record<string, unknown> };
type SessionDb = { with(values: object): Db; close(): Promise<void> };
const session = sessionSettings({ kind: { name: "app.kind", type: "text" } });

const median = (values: readonly number[]): number =>
  [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0;
const round = (value: number): number => Math.round(value * 100) / 100;

function measure(call: () => unknown): number {
  for (let index = 0; index < 200; index += 1) call();
  const samples: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const started = performance.now();
    for (let index = 0; index < OPS; index += 1) call();
    samples.push(((performance.now() - started) / OPS) * 1_000);
  }
  return round(median(samples));
}

const report: Record<string, unknown> = {
  bun: Bun.version,
  runs: RUNS,
  ops: OPS,
  unit: "microseconds per call, median of runs, no wire",
  results: {} as Record<string, Record<string, number>>,
};
const results = report.results as Record<string, Record<string, number>>;
for (const size of SIZES) {
  for (const traits of [false, true]) {
    const tables = Array.from({ length: size }, (_, at) =>
      table(
        `t${at}`,
        { id: t.identity(), title: t.text(), note: t.text().nullable() },
        traits ? { traits: [archivable()] } : {},
      ),
    );
    const app = schema({
      casing: "snake",
      tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
      tables,
    });
    const db = createClient(app, pool, {}) as unknown as Db & {
      connected: Promise<unknown>;
      close(): Promise<void>;
    };
    await db.connected;
    const values = { tenantId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21" };
    const requests = createClient(app, pool, { session }) as unknown as SessionDb & {
      connected: Promise<unknown>;
    };
    await requests.connected;
    const name = `${size} tables${traits ? ", archivable" : ""}`;
    results[name] = {
      root: measure(() => createClient(app, pool, {})),
      derive: measure(() => db.for(values)),
      "derive + 1": measure(() => db.for(values).t0),
      "with().for()": measure(() => requests.with({ kind: "user" }).for(values)),
    };
    console.error(name.padEnd(24), JSON.stringify(results[name]));
    await db.close();
    await requests.close();
  }
}
const out = join(import.meta.dir, "..", "results");
mkdirSync(out, { recursive: true });
writeFileSync(
  join(out, args.get("out") ?? "derive-cost.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(JSON.stringify(report));
