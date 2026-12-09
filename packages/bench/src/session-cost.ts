/**
 * What a typed call costs through the client on a real server, and what it puts on the wire.
 *
 * Each driver runs `--sessions` fresh processes (default 5). A session warms up with `--warm`
 * calls (default 3,000), then times `--ops` calls (default 20,000) of each operation and prints
 * microseconds per call. The report is the median of the sessions with the minimum and maximum.
 * `--count` runs each operation once through a counting relay and prints the frontend messages,
 * the backend messages and the round trips it sent.
 *
 *   bun ./packages/bench/src/session-cost.ts [--drivers postgresjs,bun] [--sessions 5]
 *   bun ./packages/bench/src/session-cost.ts --count
 *
 * The tables are `sc_kv` in the primary's database. The script creates and drops them.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { inList, schema, t, table } from "../../../src/dialects/pg/index.js";
import { openPostgres } from "../../harness/src/postgres.js";
import { primaryUrl } from "../../harness/src/topology.js";

const args = new Map<string, string>();
for (let at = 2; at < process.argv.length; at += 1) {
  const key = String(process.argv[at]);
  if (!key.startsWith("--")) continue;
  const next = process.argv[at + 1];
  const value = next === undefined || next.startsWith("--") ? "1" : next;
  args.set(key.slice(2), value);
}
const OPS = Number(args.get("ops") ?? 20_000);
const WARM = Number(args.get("warm") ?? 3_000);
const SESSIONS = Number(args.get("sessions") ?? 5);

const kv = table("sc_kv", { id: t.text().primaryKey(), title: t.text() });
const app = schema({ casing: "snake", tables: [kv] });

type Db = {
  sc_kv: {
    one(query: object): Promise<unknown>;
    find(query: object): Promise<unknown>;
    insert(row: object, options?: object): Promise<unknown>;
    delete(query: object): Promise<unknown>;
  };
  connected: Promise<unknown>;
  close(): Promise<void>;
};

const OPERATIONS: Record<string, (db: Db, index: number) => Promise<unknown>> = {
  "get hit": (db) => db.sc_kv.one({ where: { id: "a" } }),
  delete: (db, index) => db.sc_kv.delete({ where: { id: `d${String(index)}` } }),
  upsert: (db, index) =>
    db.sc_kv.insert(
      { id: "a", title: `t${String(index & 7)}` },
      { onConflict: { on: ["id"], update: ["title"] } },
    ),
  "inList read": (db) => db.sc_kv.find({ where: { id: inList(["a", "b", "c"]) }, limit: 10 }),
};

async function open(driver: string, url: string): Promise<Db> {
  const connect = (await import(`../../../src/runtime/pg/${driver}.js`)).connect as (
    url: string,
    options: object,
  ) => Db;
  const db = connect(url, { schema: app, max: 1 });
  await db.connected;
  return db;
}

/** One session: warm up, then time each operation. Prints one JSON line. */
async function session(driver: string): Promise<void> {
  const db = await open(driver, primaryUrl());
  const out: Record<string, number> = {};
  for (const [name, call] of Object.entries(OPERATIONS)) {
    for (let index = 0; index < WARM; index += 1) await call(db, index);
    const started = performance.now();
    for (let index = 0; index < OPS; index += 1) await call(db, WARM + index);
    out[name] = ((performance.now() - started) / OPS) * 1_000;
  }
  await db.close();
  console.log(JSON.stringify(out));
  process.exit(0);
}

async function prepare(): Promise<ReturnType<typeof openPostgres>> {
  const admin = openPostgres();
  await admin.unsafe(
    "drop table if exists sc_kv; create table sc_kv (id text primary key, title text not null)",
  );
  await admin.unsafe("insert into sc_kv values ('a', 'A'), ('b', 'B'), ('c', 'C')");
  await admin.unsafe(
    `insert into sc_kv select 'd' || g, 'x' from generate_series(0, ${String(WARM + OPS + 10)}) g`,
  );
  return admin;
}

async function count(driver: string): Promise<Record<string, string>> {
  const { startWireCounter } = await import("../../../tests/helpers/wire-counter.js");
  const relay = await startWireCounter(primaryUrl());
  const db = await open(driver, relay.url);
  const out: Record<string, string> = {};
  for (const [name, call] of Object.entries(OPERATIONS)) {
    await call(db, 1);
    relay.reset();
    await call(db, 2);
    const seen = relay.count();
    const sum = (counts: Record<string, number>): number =>
      Object.values(counts).reduce((total, n) => total + n, 0);
    out[name] =
      `rt=${String(seen.roundTrips)} fe=${String(sum(seen.frontend))} be=${String(sum(seen.backend))}`;
  }
  await db.close();
  await relay.close();
  return out;
}

const spread = (values: readonly number[]): string => {
  const ordered = [...values].sort((a, b) => a - b);
  const mid = ordered[Math.floor(ordered.length / 2)] as number;
  return `${mid.toFixed(1)} (${(ordered[0] as number).toFixed(1)} to ${(ordered.at(-1) as number).toFixed(1)})`;
};

async function main(): Promise<void> {
  if (args.has("session")) return session(String(args.get("session")));
  const drivers = (args.get("drivers") ?? "postgresjs,bun").split(",");
  const admin = await prepare();
  const report: Record<string, unknown> = {
    bun: Bun.version,
    ops: OPS,
    warm: WARM,
    sessions: SESSIONS,
  };
  try {
    for (const driver of drivers) {
      if (args.has("count")) {
        report[driver] = await count(driver);
        continue;
      }
      const samples: Record<string, number[]> = {};
      for (let run = 0; run < SESSIONS; run += 1) {
        const child = Bun.spawn(
          [
            "bun",
            import.meta.path,
            "--session",
            driver,
            "--ops",
            String(OPS),
            "--warm",
            String(WARM),
          ],
          { stdout: "pipe", stderr: "inherit" },
        );
        const line = (await new Response(child.stdout).text()).trim().split("\n").at(-1) as string;
        if ((await child.exited) !== 0) throw new Error(`session ${driver} ${String(run)} failed`);
        for (const [name, value] of Object.entries(JSON.parse(line) as Record<string, number>)) {
          (samples[name] ??= []).push(value);
        }
        // The deletes of a finished session are gone: put the rows back.
        await admin.unsafe(
          `insert into sc_kv select 'd' || g, 'x' from generate_series(0, ${String(WARM + OPS + 10)}) g on conflict do nothing`,
        );
      }
      report[driver] = Object.fromEntries(
        Object.entries(samples).map(([name, values]) => [name, spread(values)]),
      );
    }
  } finally {
    await admin.unsafe("drop table if exists sc_kv");
    await admin.end({ timeout: 5 });
  }
  const out = join(import.meta.dir, "..", "results");
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, args.get("out") ?? "session-cost.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(JSON.stringify(report, null, 2));
}

await main();
