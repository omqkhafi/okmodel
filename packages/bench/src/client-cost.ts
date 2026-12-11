/**
 * What the client costs per call with the wire removed.
 *
 * The pool is wrapped. A statement the bench knows answers at once with canned
 * rows, so the number is OKModel's own work: handle, read call, shape key,
 * plan cache, row mapping, and the awaits between them. No socket is involved.
 * Every other statement (the server check at connect) goes to the real pool.
 *
 * Each cell is the median of `--runs` runs (default 10) of `--ops` calls
 * (default 20,000), in microseconds per call. Three variants show where the
 * time goes:
 *
 * - `client`: the call as written, `db.kv.one(...)`
 * - `+hooks`: the same call with `onQuery`, `onWrite` and warnings registered
 * - `pool`: the wrapper's own `execute`, the floor of this method
 *
 *   bun ./packages/bench/src/client-cost.ts [--runs 10] [--ops 20000]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

import type { DriverPool, ExecuteResult } from "../../../src/contracts/driver.js";
import { schema, table, t } from "../../../src/dialects/pg/index.js";
import { open } from "../../../src/adapters/pg/bunsql.js";
import { connect } from "../../../src/runtime/pg/bun.js";
import { queryObserver, writeObserver } from "../../../src/runtime/observe.js";
import { otel } from "../../../src/runtime/otel.js";
import { warnings } from "../../../src/runtime/warnings/index.js";
import { isolatedSchemaName, primaryUrl } from "../../harness/src/index.js";

const args = new Map<string, string>();
for (let at = 2; at < process.argv.length; at += 2) {
  args.set(String(process.argv[at]).replace(/^--/, ""), String(process.argv[at + 1]));
}
const RUNS = Number(args.get("runs") ?? 10);
const OPS = Number(args.get("ops") ?? 20_000);

const kv = table(
  "kv",
  { namespace: t.text(), key: t.text(), value: t.text() },
  { primaryKey: ["namespace", "key"] },
);
const app = schema({ tables: [kv] });

const HIT: ExecuteResult = { rows: [["bench", "k", "v"]], count: 1, reported: 1, notices: [] };
const MISS: ExecuteResult = { rows: [], count: 0, reported: 0, notices: [] };
const WROTE: ExecuteResult = { rows: [], count: 0, reported: 1, notices: [] };
const UPSERTED: ExecuteResult = {
  rows: [["bench", "k", "v"]],
  count: 1,
  reported: 1,
  notices: [],
};

/** Answers the hot statements with canned rows and passes the rest through. */
function stubbed(inner: DriverPool): DriverPool {
  const answer = (
    text: string,
    params: readonly unknown[] | undefined,
  ): ExecuteResult | undefined => {
    if (text.startsWith("select t.")) return params?.[1] === "absent" ? MISS : HIT;
    if (text.startsWith("insert into")) return UPSERTED;
    if (text.startsWith("update ") || text.startsWith("delete ")) return WROTE;
    return undefined;
  };
  return {
    ...inner,
    execute(text, params, options) {
      return Promise.resolve(answer(text, params) ?? inner.execute(text, params, options));
    },
  } as DriverPool;
}

type AnyDb = {
  kv: {
    one(options: object): Promise<unknown>;
    insert(row: object, options?: object): Promise<unknown>;
    update(options: object): Promise<unknown>;
    delete(options: object): Promise<unknown>;
  };
  connected: Promise<unknown>;
  close(): Promise<void>;
};

const NS = "bench";
const CALLS: Record<string, (db: AnyDb, index: number) => Promise<unknown>> = {
  "one hit": (db) => db.kv.one({ where: { namespace: NS, key: "k" } }),
  "one miss": (db) => db.kv.one({ where: { namespace: NS, key: "absent" } }),
  "insert on conflict": (db, index) =>
    db.kv.insert(
      { namespace: NS, key: "k", value: `v${index & 7}` },
      { onConflict: { on: ["namespace", "key"], update: ["value"] } },
    ),
  update: (db, index) =>
    db.kv.update({ where: { namespace: NS, key: "k" }, set: { value: `w${index & 7}` } }),
  delete: (db, index) => db.kv.delete({ where: { namespace: NS, key: `d${index}` } }),
};

const median = (values: readonly number[]): number => {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.floor(ordered.length / 2)] ?? 0;
};
const round = (value: number): number => Math.round(value * 100) / 100;

async function time(call: (index: number) => Promise<unknown>): Promise<number> {
  for (let index = 0; index < 2_000; index += 1) await call(index);
  const samples: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const started = performance.now();
    for (let index = 0; index < OPS; index += 1) await call(index);
    samples.push(((performance.now() - started) / OPS) * 1_000);
  }
  return round(median(samples));
}

async function main(): Promise<void> {
  const url = primaryUrl();
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const schemaName = isolatedSchemaName();
  const report: Record<string, unknown> = {
    bun: Bun.version,
    runs: RUNS,
    ops: OPS,
    unit: "microseconds per call, median of runs, no wire",
    results: {} as Record<string, Record<string, number>>,
  };
  const results = report.results as Record<string, Record<string, number>>;
  try {
    await admin.unsafe(`create schema ${schemaName}`);
    await admin.unsafe(
      `create table ${schemaName}.kv (namespace text not null, key text not null, value text not null, primary key (namespace, key))`,
    );
    const plain = stubbed(open({ url, max: 1, searchPath: schemaName }));
    const db = connect(plain, { schema: app }) as unknown as AnyDb;
    await db.connected;
    const floor = await time(() => plain.execute("select t.", ["a", "b"]));
    const observed = stubbed(open({ url, max: 1, searchPath: schemaName }));
    const span = {
      end() {},
      setAttribute() {},
      setAttributes() {},
      setStatus() {},
      recordException() {},
    };
    const tracer = { startSpan: () => span };
    const hooked = connect(observed, {
      schema: app,
      onQuery: queryObserver({ query() {} }),
      onWrite: writeObserver(),
      warnings: warnings({ onWarning() {} }),
      observe: [otel({ tracer: tracer as never }).observe],
    } as never) as unknown as AnyDb;
    await hooked.connected;
    for (const [name, call] of Object.entries(CALLS)) {
      results[name] = {
        pool: floor,
        client: await time((index) => call(db, index)),
        "+hooks": await time((index) => call(hooked, index)),
      };
      console.error(name.padEnd(20), JSON.stringify(results[name]));
    }
    await db.close();
    await hooked.close();
  } finally {
    await admin.unsafe(`drop schema if exists ${schemaName} cascade`);
    await admin.end({ timeout: 5 });
  }
  const out = join(import.meta.dir, "..", "results");
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, args.get("out") ?? "client-cost.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(JSON.stringify(report));
}

await main();
