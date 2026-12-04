/**
 * Client hot path against the raw driver.
 *
 * For each driver (Bun.sql, node-postgres, postgres.js) and each statement
 * (`one` hit, `one` miss, `insert` with `onConflict`, `update`, `delete`, and a
 * transaction holding one `one`), three layers run the same SQL text on one
 * connection:
 *
 * - `raw`: the driver's own API, unnamed protocol, rows as arrays
 * - `adapter`: `open(...).execute(text, params)` from `src/adapters/pg`
 * - `client`: the OKModel call (`db.kv.one(...)`, `db.tx(...)`)
 *
 * Each cell is the median of `--runs` runs (default 10) of `--ops` sequential
 * operations (default 2,000) after a warm-up. The layers of one cell alternate
 * run by run, so VM drift lands on all of them. Nothing fails on the numbers.
 *
 *   bun ./packages/bench/src/hot-path.ts [--runs 10] [--ops 2000] [--only bun,pg]
 *
 * The JSON lands in `results/hot-path.json`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SQL as BunSQL } from "bun";
import pg from "pg";
import postgres from "postgres";

import type { DriverPool } from "../../../src/contracts/driver.js";
import { schema, table, t } from "../../../src/dialects/pg/index.js";
import { open as openBun } from "../../../src/adapters/pg/bunsql.js";
import { open as openPg } from "../../../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../../../src/adapters/pg/postgresjs.js";
import { connect as connectBun } from "../../../src/runtime/pg/bun.js";
import { connect as connectPg } from "../../../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../../../src/runtime/pg/postgresjs.js";
import { isolatedSchemaName, primaryUrl } from "../../harness/src/index.js";

/** The installed version of a package. */
const versionOf = (name: string): string =>
  (
    JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "..", "node_modules", name, "package.json"),
        "utf8",
      ),
    ) as { version: string }
  ).version;

const args = new Map<string, string>();
for (let at = 2; at < process.argv.length; at += 2) {
  args.set(String(process.argv[at]).replace(/^--/, ""), String(process.argv[at + 1]));
}
const RUNS = Number(args.get("runs") ?? 10);
const OPS = Number(args.get("ops") ?? 2_000);
const WARMUP = Math.min(OPS, 300);
const ONLY = (args.get("only") ?? "bun,pg,postgres").split(",");
/** Statement names to run, comma separated. Absent: all. */
const ONLY_STATEMENTS = args.get("statements")?.split(",");
/** Statement timeout in ms for the adapter and client layers. Absent: none. */
const TIMEOUT = args.has("timeout") ? Number(args.get("timeout")) : undefined;

const kv = table(
  "kv",
  { namespace: t.text(), key: t.text(), value: t.text() },
  { primaryKey: ["namespace", "key"] },
);
const app = schema({ tables: [kv] });

type Layer = "raw" | "adapter" | "client";
type Op = (index: number) => Promise<unknown>;
type Statement = {
  readonly name: string;
  /** Rows the statement needs before a run, one per op. Untimed. */
  readonly seed?: boolean;
};

const STATEMENTS: readonly Statement[] = [
  { name: "one hit" },
  { name: "one miss" },
  { name: "insert on conflict" },
  { name: "update" },
  { name: "delete", seed: true },
  { name: "tx one" },
];

/** The wire text each statement runs, taken from OKModel's own `.sql()`. */
const TEXT = {
  one: 'select t."namespace", t."key", t."value" from "kv" t where t."namespace" = $1 and t."key" = $2 limit 2',
  insert:
    'insert into "kv" ("namespace", "key", "value") values ($1::text, $2::text, $3::text) on conflict ("namespace", "key") do update set "value" = excluded."value" returning "namespace", "key", "value"',
  update: 'update "kv" as t set "value" = $1::text where t."namespace" = $2 and t."key" = $3',
  delete: 'delete from "kv" as t where t."namespace" = $1 and t."key" = $2',
} as const;

const NS = "bench";

type Rig = {
  readonly driver: string;
  readonly ops: (layer: Layer, statement: string) => Op;
  readonly close: () => Promise<void>;
};

const identity = (value: string): string => value;
const WIRE = { getTypeParser: () => identity };

/** Raw driver calls. `run(text, params)` is one autocommit statement. */
type RawSide = {
  readonly run: (text: string, params: readonly string[]) => Promise<unknown>;
  readonly tx: (text: string, params: readonly string[]) => Promise<unknown>;
  readonly close: () => Promise<void>;
};

function rawBun(url: string, searchPath: string): RawSide {
  const sql = new BunSQL(url, {
    max: 1,
    prepare: false,
    bigint: false,
    connection: { search_path: searchPath },
  });
  return {
    run: (text, params) => sql.unsafe(text, [...params]).raw(),
    tx: (text, params) => sql.begin((tx) => tx.unsafe(text, [...params]).raw()),
    close: () => sql.close(),
  };
}

function rawPg(url: string, searchPath: string): RawSide {
  const pool = new pg.Pool({
    connectionString: url,
    max: 1,
    options: `-c search_path=${searchPath}`,
    types: WIRE,
  });
  const query = (conn: { query: typeof pool.query }, text: string, values?: readonly string[]) =>
    conn.query({ text, values: values as string[], rowMode: "array" } as never);
  return {
    run: (text, params) => query(pool, text, params),
    async tx(text, params) {
      const conn = await pool.connect();
      try {
        await query(conn, "BEGIN");
        const out = await query(conn, text, params);
        await query(conn, "COMMIT");
        return out;
      } catch (error) {
        await query(conn, "ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        conn.release();
      }
    },
    close: () => pool.end(),
  };
}

function rawPostgres(url: string, searchPath: string): RawSide {
  const sql = postgres(url, {
    max: 1,
    prepare: false,
    onnotice: () => {},
    connection: { search_path: searchPath },
  });
  return {
    run: (text, params) => sql.unsafe(text, [...params]).values(),
    tx: (text, params) => sql.begin((tx) => tx.unsafe(text, [...params]).values()),
    close: () => sql.end({ timeout: 5 }),
  };
}

/** The statement's parameters for op `index`. */
function paramsOf(statement: string, index: number): readonly string[] {
  const key = statement === "delete" ? `d${index}` : "k";
  switch (statement) {
    case "one miss":
      return [NS, "absent"];
    case "insert on conflict":
      return [NS, "k", `v${index & 7}`];
    case "update":
      return [`w${index & 7}`, NS, "k"];
    case "delete":
      return [NS, key];
    default:
      return [NS, "k"];
  }
}

const textOf = (statement: string): string =>
  statement === "insert on conflict"
    ? TEXT.insert
    : statement === "update"
      ? TEXT.update
      : statement === "delete"
        ? TEXT.delete
        : TEXT.one;

type AnyDb = {
  kv: {
    one(options: object): Promise<unknown>;
    insert(row: object, options?: object): Promise<unknown>;
    update(options: object): Promise<unknown>;
    delete(options: object): Promise<unknown>;
  };
  tx<T>(body: (tx: AnyDb) => Promise<T>): Promise<T>;
  connected: Promise<unknown>;
  close(): Promise<void>;
};

/** The OKModel call for statement `name` on op `index`. */
function clientOp(db: AnyDb, name: string, index: number): Promise<unknown> {
  switch (name) {
    case "one hit":
      return db.kv.one({ where: { namespace: NS, key: "k" } });
    case "one miss":
      return db.kv.one({ where: { namespace: NS, key: "absent" } });
    case "insert on conflict":
      return db.kv.insert(
        { namespace: NS, key: "k", value: `v${index & 7}` },
        { onConflict: { on: ["namespace", "key"], update: ["value"] } },
      );
    case "update":
      return db.kv.update({ where: { namespace: NS, key: "k" }, set: { value: `w${index & 7}` } });
    case "delete":
      return db.kv.delete({ where: { namespace: NS, key: `d${index}` } });
    default:
      return db.tx((tx) => tx.kv.one({ where: { namespace: NS, key: "k" } }));
  }
}

async function rig(driver: string, url: string, searchPath: string): Promise<Rig> {
  const raw =
    driver === "bun"
      ? rawBun(url, searchPath)
      : driver === "pg"
        ? rawPg(url, searchPath)
        : rawPostgres(url, searchPath);
  const open = driver === "bun" ? openBun : driver === "pg" ? openPg : openPostgres;
  const connect = (driver === "bun"
    ? connectBun
    : driver === "pg"
      ? connectPg
      : connectPostgres) as unknown as (target: string, options: object) => AnyDb;
  const pool: DriverPool = open({ url, max: 1, searchPath });
  const db = connect(url, {
    schema: app,
    max: 1,
    searchPath,
    ...(TIMEOUT === undefined ? {} : { timeouts: { statement: TIMEOUT } }),
  });
  await db.connected;
  // Warm the plan cache and every lazy chunk the six statements touch.
  for (const statement of STATEMENTS) {
    await clientOp(db, statement.name, 0).catch(() => undefined);
  }
  return {
    driver,
    ops(layer, statement) {
      const text = textOf(statement);
      if (statement === "tx one") {
        if (layer === "raw") return () => raw.tx(TEXT.one, [NS, "k"]);
        if (layer === "adapter") {
          return async () => {
            const conn = await (
              pool.reserve as () => Promise<
                import("../../../src/contracts/driver.js").DriverConnection
              >
            )();
            try {
              await conn.execute("BEGIN");
              await conn.execute(TEXT.one, [NS, "k"]);
              await conn.execute("COMMIT");
            } finally {
              await conn.release();
            }
          };
        }
        return (index) => clientOp(db, statement, index);
      }
      if (layer === "raw") return (index) => raw.run(text, paramsOf(statement, index));
      if (layer === "adapter") {
        const options = TIMEOUT === undefined ? undefined : { timeout: TIMEOUT };
        return (index) => pool.execute(text, paramsOf(statement, index), options);
      }
      return (index) => clientOp(db, statement, index);
    },
    async close() {
      await db.close();
      await pool.close();
      await raw.close();
    },
  };
}

async function timeRun(op: Op, ops: number): Promise<number> {
  const started = performance.now();
  for (let index = 0; index < ops; index += 1) await op(index);
  return (performance.now() - started) / ops;
}

const median = (values: readonly number[]): number => {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.floor(ordered.length / 2)] ?? 0;
};

const round = (value: number): number => Math.round(value * 1_000) / 1_000;

async function seed(admin: postgres.Sql, schemaName: string, rows: number): Promise<void> {
  await admin.unsafe(`truncate ${schemaName}.kv`);
  await admin.unsafe(
    `insert into ${schemaName}.kv select '${NS}', 'd' || g, 'v' from generate_series(0, ${rows - 1}) g`,
  );
  await admin.unsafe(`insert into ${schemaName}.kv values ('${NS}', 'k', 'v')`);
}

type Cell = Record<Layer, { median: number; samples: number[] }>;

async function main(): Promise<void> {
  const url = primaryUrl();
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const schemaName = isolatedSchemaName();
  const server = await admin`select current_setting('server_version') as v`;
  const report: Record<string, unknown> = {
    server: server[0]?.v,
    bun: Bun.version,
    pg: versionOf("pg"),
    postgres: versionOf("postgres"),
    runs: RUNS,
    ops: OPS,
    warmup: WARMUP,
    unit: "ms per op, median of runs",
    results: {} as Record<string, Record<string, Cell>>,
  };
  const results = report.results as Record<string, Record<string, Cell>>;
  try {
    await admin.unsafe(`create schema ${schemaName}`);
    await admin.unsafe(
      `create table ${schemaName}.kv (namespace text not null, key text not null, value text not null, primary key (namespace, key))`,
    );
    for (const driver of ONLY) {
      const subject = await rig(driver, url, schemaName);
      results[driver] = {};
      try {
        for (const statement of STATEMENTS) {
          if (ONLY_STATEMENTS !== undefined && !ONLY_STATEMENTS.includes(statement.name)) continue;
          const cell: Cell = {
            raw: { median: 0, samples: [] },
            adapter: { median: 0, samples: [] },
            client: { median: 0, samples: [] },
          };
          const layers: Layer[] = ["raw", "adapter", "client"];
          for (let run = -1; run < RUNS; run += 1) {
            // The first pass is a warm-up for every layer and is not recorded.
            const turn = run < 0 ? 0 : run;
            // Rotate the order so no layer always follows the same neighbour.
            const order = layers.map((_, at) => layers[(at + turn) % layers.length] as Layer);
            for (const layer of order) {
              await seed(admin, schemaName, OPS + WARMUP);
              const op = subject.ops(layer, statement.name);
              if (run < 0) {
                await timeRun(op, WARMUP);
                continue;
              }
              cell[layer].samples.push(round(await timeRun(op, OPS)));
            }
          }
          for (const layer of layers) cell[layer].median = round(median(cell[layer].samples));
          results[driver][statement.name] = cell;
          console.error(
            `${driver.padEnd(9)}${statement.name.padEnd(20)} raw ${cell.raw.median.toFixed(3)}  adapter ${cell.adapter.median.toFixed(3)}  client ${cell.client.median.toFixed(3)}`,
          );
        }
      } finally {
        await subject.close();
      }
    }
  } finally {
    await admin.unsafe(`drop schema if exists ${schemaName} cascade`);
    await admin.end({ timeout: 5 });
  }
  const out = join(import.meta.dir, "..", "results");
  mkdirSync(out, { recursive: true });
  const file = args.get("out") ?? "hot-path.json";
  writeFileSync(join(out, file), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}

await main();
