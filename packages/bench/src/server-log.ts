/**
 * Round trips from the server's own log.
 *
 * Turns on `log_statement = 'all'`, runs one call per driver on a connection whose backend pid it
 * knows, and prints what the server logged for that pid between two markers. A simple-query
 * message is one `statement:` entry however many statements it holds, and an extended-protocol
 * statement is one `execute` entry, so the entries are the messages the server was asked to run.
 * It resets the setting when it ends.
 *
 * Needs the `docker` CLI and the container that runs the server: the topology's primary
 * (`okmodel-primary-1`) by default, or the one named in `OKM_LOG_CONTAINER` with `OKM_LOG_URL`.
 *
 *   bun ./packages/bench/src/server-log.ts [round-trips-server-log.json]
 *
 * The JSON lands in `results/`. Nothing fails on the numbers.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

import type { DriverPool } from "../../../src/contracts/driver.js";
import { open as openBun } from "../../../src/adapters/pg/bunsql.js";
import { open as openPg } from "../../../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../../../src/adapters/pg/postgresjs.js";
import { schema, t, table } from "../../../src/dialects/pg/index.js";
import { connect as connectBun } from "../../../src/runtime/pg/bun.js";
import { connect as connectPg } from "../../../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../../../src/runtime/pg/postgresjs.js";
import { isolatedSchemaName, primaryUrl } from "../../harness/src/index.js";

const kv = table(
  "kv",
  { namespace: t.text(), key: t.text(), value: t.text() },
  { primaryKey: ["namespace", "key"] },
);
const app = schema({ tables: [kv] });
const WHERE = { where: { namespace: "ns", key: "k" } };

type Db = {
  kv: {
    one(options: object): Promise<unknown>;
    update(options: object): Promise<unknown>;
  };
  tx<T>(body: (tx: Db) => Promise<T>): Promise<T>;
  connected: Promise<unknown>;
  close(): Promise<void>;
};

const DRIVERS = [
  { name: "bun", open: openBun, connect: connectBun },
  { name: "pg", open: openPg, connect: connectPg },
  { name: "postgres", open: openPostgres, connect: connectPostgres },
] as const;

/** The container whose log is read. Set `OKM_LOG_CONTAINER` and `OKM_LOG_URL` for a server of your own. */
const CONTAINER = process.env.OKM_LOG_CONTAINER ?? "okmodel-primary-1";
const URL_ = process.env.OKM_LOG_URL ?? primaryUrl();

/** The server log, one string per line. */
function serverLog(): string[] {
  const run = Bun.spawnSync(["docker", "logs", CONTAINER], { stdout: "pipe", stderr: "pipe" });
  return `${run.stdout.toString()}\n${run.stderr.toString()}`.split("\n");
}

/** What the server logged for `pid` between the two markers, as one entry per message. */
function between(lines: readonly string[], pid: number, start: string, end: string): string[] {
  const mine = lines.filter(
    (line) => line.includes(`[${String(pid)}]`) && /LOG:\s+(statement|execute)/.test(line),
  );
  const from = mine.findIndex((line) => line.includes(start));
  const to = mine.findIndex((line) => line.includes(end));
  return mine.slice(from + 1, to).map((line) => line.replace(/^.*?LOG:\s+/, "").slice(0, 150));
}

async function main(): Promise<void> {
  const admin = postgres(URL_, { max: 1, onnotice: () => {} });
  const path = isolatedSchemaName();
  const results: Record<string, Record<string, string[]>> = {};
  try {
    await admin.unsafe(`create schema ${path}`);
    await admin.unsafe(
      `create table ${path}.kv (namespace text not null, key text not null, value text not null, primary key (namespace, key))`,
    );
    await admin.unsafe(`insert into ${path}.kv values ('ns', 'k', 'v')`);
    await admin.unsafe("alter system set log_statement = 'all'");
    await admin.unsafe("select pg_reload_conf()");
    await Bun.sleep(500);
    const version = (await admin`select current_setting('server_version') as v`)[0]?.v;
    for (const driver of DRIVERS) {
      const pool: DriverPool = driver.open({ url: URL_, max: 1, searchPath: path });
      const db = (driver.connect as unknown as (p: DriverPool, o: object) => Db)(pool, {
        schema: app,
      });
      await db.connected;
      const pid = Number((await pool.execute("select pg_backend_pid()")).rows[0]?.[0]);
      const cases: Record<string, () => Promise<unknown>> = {
        "one, no transaction": () => db.kv.one(WHERE),
        "tx holding one statement": () => db.tx((tx) => tx.kv.one(WHERE)),
        "tx holding one write": () =>
          db.tx((tx) => tx.kv.update({ ...WHERE, set: { value: "w" } })),
      };
      const mine: Record<string, string[]> = {};
      results[driver.name] = mine;
      for (const [name, call] of Object.entries(cases)) {
        await call();
        const stamp = `${driver.name}-${name.replaceAll(/\W+/g, "-")}`;
        await pool.execute(`select 'start-${stamp}'`);
        await call();
        await pool.execute(`select 'end-${stamp}'`);
        await Bun.sleep(200);
        const entries = between(serverLog(), pid, `start-${stamp}`, `end-${stamp}`);
        mine[name] = entries;
        console.error(
          `${driver.name.padEnd(9)}${name.padEnd(28)} ${String(entries.length)} messages`,
        );
      }
      await db.close();
    }
    const out = join(import.meta.dir, "..", "results");
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(out, process.argv[2] ?? "server-log.json"),
      `${JSON.stringify({ server: version, bun: Bun.version, results }, null, 2)}\n`,
    );
    console.log(JSON.stringify({ server: version, results }));
  } finally {
    await admin.unsafe("alter system reset log_statement").catch(() => undefined);
    await admin.unsafe("select pg_reload_conf()").catch(() => undefined);
    await admin.unsafe(`drop schema if exists ${path} cascade`).catch(() => undefined);
    await admin.end({ timeout: 5 });
  }
}

await main();
