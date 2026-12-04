/**
 * Round trips for one statement, counted on the wire.
 *
 * A counting relay sits between each driver and Postgres. It parses both
 * streams. A trip is a client send that follows a server reply. `syncs` is the
 * number of `ReadyForQuery` messages the server sent, so `syncs > trips` means
 * the driver pipelined. `statements` is the SQL the server was asked to parse
 * or run, in order.
 *
 * Cases per driver (Bun.sql, node-postgres, postgres.js):
 *
 * - `raw tx`: the driver's own transaction call with one statement
 * - `adapter tx`: `reserve()`, `BEGIN`, statement, `COMMIT`, `release()`, as the runtime sends them
 * - `client one`: `db.kv.one(...)`, no transaction
 * - `client tx`: `db.tx(tx => tx.kv.one(...))`
 * - `client write`: `db.kv.update(...)`, autocommit
 * - `rls one`, `rls tx`, `rls write`: the same with `rlsTenancy` and `db.for({ tenantId })`
 *
 *   bun ./packages/bench/src/round-trips.ts
 *
 * The JSON lands in `results/round-trips.json`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SQL as BunSQL } from "bun";
import pg from "pg";
import postgres from "postgres";

import type { DriverConnection, DriverPool } from "../../../src/contracts/driver.js";
import { renderCatalog } from "../../../src/dialects/pg/ddl.js";
import { id, schema, table, t, text } from "../../../src/dialects/pg/index.js";
import { open as openBun } from "../../../src/adapters/pg/bunsql.js";
import { open as openPg } from "../../../src/adapters/pg/nodepostgres.js";
import { open as openPostgres } from "../../../src/adapters/pg/postgresjs.js";
import { connect as connectBun } from "../../../src/runtime/pg/bun.js";
import { connect as connectPg } from "../../../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../../../src/runtime/pg/postgresjs.js";
import { rlsTenancy } from "../../../src/runtime/tenancy/index.js";
import { isolatedSchemaName, primaryUrl } from "../../harness/src/index.js";
import { startCountProxy, type WireCount } from "../../harness/src/proxy.js";

const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const PASSWORD = "rlsappsecret";

const kv = table(
  "kv",
  { namespace: t.text(), key: t.text(), value: t.text() },
  { primaryKey: ["namespace", "key"] },
);
const plain = schema({ tables: [kv] });
const notes = table("notes", { id: id({ default: "none" }), title: text() });
const scoped = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});

const ONE =
  'select t."namespace", t."key", t."value" from "kv" t where t."namespace" = $1 and t."key" = $2 limit 2';

type AnyDb = {
  kv: {
    one(options: object): Promise<unknown>;
    update(options: object): Promise<unknown>;
  };
  notes: {
    one(options: object): Promise<unknown>;
    update(options: object): Promise<unknown>;
  };
  tx<T>(body: (tx: AnyDb) => Promise<T>): Promise<T>;
  for(scope: object): AnyDb;
  connected: Promise<unknown>;
  close(): Promise<void>;
};
type Connect = (target: string, options: object) => AnyDb;

const DRIVERS = [
  { name: "bun", open: openBun, connect: connectBun as unknown as Connect },
  { name: "pg", open: openPg, connect: connectPg as unknown as Connect },
  { name: "postgres", open: openPostgres, connect: connectPostgres as unknown as Connect },
] as const;

/** `url` with another login. */
function roleUrl(url: string, role: string): string {
  const next = new URL(url);
  next.username = role;
  next.password = PASSWORD;
  return next.toString();
}

/** What the node-postgres client offers here; the repo's own typings for `pg` list less. */
type Queryable = { query(text: string, values?: readonly string[]): Promise<unknown> };

type RawTx = { readonly run: () => Promise<void>; readonly close: () => Promise<unknown> };

async function rawTx(driver: string, url: string, searchPath: string): Promise<RawTx> {
  if (driver === "bun") {
    const sql = new BunSQL(url, {
      max: 1,
      prepare: false,
      connection: { search_path: searchPath },
    });
    return {
      run: async () => {
        await sql.begin((tx) => tx.unsafe(ONE, ["bench", "k"]).raw());
      },
      close: () => sql.close(),
    };
  }
  if (driver === "pg") {
    const pool = new pg.Pool({
      connectionString: url,
      max: 1,
      options: `-c search_path=${searchPath}`,
    });
    return {
      run: async () => {
        const conn = (await pool.connect()) as unknown as Queryable & { release(): void };
        try {
          await conn.query("BEGIN");
          await conn.query(ONE, ["bench", "k"]);
          await conn.query("COMMIT");
        } finally {
          conn.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const sql = postgres(url, { max: 1, prepare: false, connection: { search_path: searchPath } });
  return {
    run: async () => {
      await sql.begin((tx) => tx.unsafe(ONE, ["bench", "k"]));
    },
    close: () => sql.end({ timeout: 5 }),
  };
}

type Row = WireCount & { readonly case: string };

async function main(): Promise<void> {
  const url = primaryUrl();
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  const schemaName = isolatedSchemaName();
  const role = `a_${schemaName}`;
  const proxy = await startCountProxy(url);
  const roleProxy = roleUrl(proxy.url, role);
  const server = (await admin`select current_setting('server_version') as v`)[0]?.v;
  const results: Record<string, Row[]> = {};
  try {
    await admin.unsafe(`create schema ${schemaName}`);
    await admin.unsafe(
      `create table ${schemaName}.kv (namespace text not null, key text not null, value text not null, primary key (namespace, key))`,
    );
    await admin.unsafe(`insert into ${schemaName}.kv values ('bench', 'k', 'v')`);
    for (const statement of renderCatalog(scoped.catalog, schemaName)) {
      await admin.unsafe(statement);
    }
    await admin.unsafe(`create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`);
    await admin.unsafe(`grant connect on database okm to ${role}`);
    await admin.unsafe(`grant usage on schema ${schemaName} to ${role}`);
    await admin.unsafe(
      `grant select, insert, update, delete on all tables in schema ${schemaName} to ${role}`,
    );
    await admin.unsafe(`alter role ${role} set search_path to ${schemaName}`);
    await admin.unsafe(
      `insert into ${schemaName}.notes (id, tenant_id, title) values ('${TENANT}', '${TENANT}', 'alpha')`,
    );

    for (const driver of DRIVERS) {
      const rows: Row[] = [];
      const record = async (name: string, call: () => Promise<unknown>): Promise<void> => {
        await call();
        proxy.mark();
        await call();
        rows.push({ case: name, ...proxy.count() });
      };

      const raw = await rawTx(driver.name, proxy.url, schemaName);
      await record("raw tx", raw.run);

      const pool: DriverPool = driver.open({ url: proxy.url, max: 1, searchPath: schemaName });
      await record("adapter tx", async () => {
        const conn = await (pool.reserve as () => Promise<DriverConnection>)();
        try {
          await conn.execute("BEGIN");
          await conn.execute(ONE, ["bench", "k"]);
          await conn.execute("COMMIT");
        } finally {
          await conn.release();
        }
      });
      await pool.close();
      await raw.close();

      const db = driver.connect(proxy.url, { schema: plain, max: 1, searchPath: schemaName });
      await db.connected;
      const where = { where: { namespace: "bench", key: "k" } };
      await record("client one", () => db.kv.one(where));
      await record("client write", () => db.kv.update({ ...where, set: { value: "w" } }));
      await record("client tx", () => db.tx((tx) => tx.kv.one(where)));
      await db.close();

      const rls = driver.connect(roleProxy, { schema: scoped, max: 1, searchPath: schemaName });
      await rls.connected;
      const tenant = rls.for({ tenantId: TENANT });
      const note = { where: { id: TENANT } };
      await record("rls one", () => tenant.notes.one(note));
      await record("rls write", () => tenant.notes.update({ ...note, set: { title: "beta" } }));
      await record("rls tx", () => tenant.tx((tx) => tx.notes.one(note)));
      await rls.close();

      results[driver.name] = rows;
      for (const row of rows) {
        console.error(
          `${driver.name.padEnd(9)}${row.case.padEnd(14)} trips ${row.trips} syncs ${row.syncs}  ${row.statements.map((s) => s.slice(0, 28)).join(" | ")}`,
        );
      }
    }
  } finally {
    await proxy.close();
    await admin.unsafe(`drop schema if exists ${schemaName} cascade`);
    await admin.unsafe(`drop owned by ${role}`).catch(() => undefined);
    await admin.unsafe(`drop role if exists ${role}`).catch(() => undefined);
    await admin.end({ timeout: 5 });
  }
  const out = join(import.meta.dir, "..", "results");
  mkdirSync(out, { recursive: true });
  const report = { server, bun: Bun.version, results };
  writeFileSync(
    join(out, process.argv[2] ?? "round-trips.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  console.log(JSON.stringify(report));
}

await main();
