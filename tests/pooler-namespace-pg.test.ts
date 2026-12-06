/**
 * Two namespace clients on one pooled database, through PgBouncer in transaction mode.
 *
 * `track_extra_parameters = IntervalStyle,search_path` makes PgBouncer restore a client's
 * `search_path` for each transaction. A server only reports it to the pooler from PostgreSQL 18,
 * so the proof runs on 18 and later and stops on an older major. One server connection serves both
 * clients (`default_pool_size = 1`), so a path that is not restored lands a row in the other schema.
 *
 * The pooler is a `pgbouncer` binary on the PATH, or the one `OKM_POOLER_TRACK_URL` names: a
 * PgBouncer with that setting in front of the topology primary. With neither, the test fails where
 * `OKM_REQUIRE_POOLER=1` (the CI pooler job) and is a printed skip elsewhere. An older major is a
 * printed skip too.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

import { quoteIdent } from "../src/dialects/pg/quote.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { poolerGate, poolerRegistration, withPgbouncer } from "./pgbouncer.js";

const gate = await loadPostgresGate();
const pooler = await poolerGate(process.env.OKM_POOLER_TRACK_URL);

/** The server's major version, or `undefined` when there is no database. */
async function serverMajor(): Promise<number | undefined> {
  if (!gate.run) return undefined;
  const sql = postgres(primaryUrl(), { max: 1, onnotice: () => {} });
  try {
    const rows = await sql`select current_setting('server_version_num')::int / 10000 as major`;
    return Number(rows[0]?.major);
  } finally {
    await sql.end({ timeout: 1 });
  }
}

const major = await serverMajor();

const app = schema({
  tables: [table("notes", { id: t.integer().primaryKey(), title: t.text() })],
});

const DRIVERS = [
  { name: "postgres.js", connect: connectPostgres },
  {
    name: "node-postgres",
    connect: connectPg as unknown as typeof connectPostgres,
  },
  { name: "Bun.sql", connect: connectBun as unknown as typeof connectPostgres },
] as const;

/** Runs `body` with the PgBouncer that tracks `search_path`: the one given, or one started here. */
async function withTracking(body: (url: string) => Promise<void>): Promise<void> {
  const given = process.env.OKM_POOLER_TRACK_URL;
  if (given !== undefined && given !== "") return body(given);
  await withPgbouncer(0, body, {
    poolSize: 1,
    lines: "track_extra_parameters = IntervalStyle,search_path",
  });
}

/** A `.okm` directory that records `name` as the catalog namespace. */
function namespaceDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-pooler-two-"));
  writeFileSync(join(dir, "namespace"), `${name}\n`);
  return dir;
}

for (const driver of DRIVERS) {
  const name = `${driver.name}: two namespaces on one pooled database keep their own schema`;
  if (major !== undefined && major < 18) {
    console.warn(
      `SKIPPED ${name}: path tracking needs PostgreSQL 18 or later, server is ${String(major)}`,
    );
    test.skip(name, () => undefined);
    continue;
  }
  poolerRegistration(pooler, name, () =>
    postgresTest(
      gate,
      name,
      async () => {
        const direct = postgres(primaryUrl(), { max: 1, onnotice: () => {} });
        const stamp = Math.random().toString(36).slice(2, 10);
        const names = [`okm_pa_${stamp}`, `okm_pb_${stamp}`] as const;
        const dirs = names.map(namespaceDir);
        try {
          for (const name of names) {
            await direct.unsafe(`create schema ${quoteIdent(name)}`);
            await direct.unsafe(
              `create table ${quoteIdent(name)}.notes (id integer primary key, title text not null)`,
            );
          }
          await withTracking(async (url) => {
            const [a, b] = dirs.map((catalogDir) =>
              driver.connect(url, { schema: app, catalogDir, max: 2 }),
            );
            if (a === undefined || b === undefined) throw new Error("two clients");
            try {
              await a.connected;
              await b.connected;
              for (let id = 0; id < 10; id += 1) {
                await a.notes.insert({ id, title: "a" });
                await b.notes.insert({ id, title: "b" });
              }
              await Promise.all(
                Array.from({ length: 10 }, (_, index) =>
                  Promise.all([
                    a.notes.insert({ id: 100 + index, title: "a" }),
                    b.notes.insert({ id: 100 + index, title: "b" }),
                  ]),
                ),
              );
              await a.tx(async (tx) => {
                await tx.notes.insert({ id: 500, title: "a" });
              });
              await b.tx(async (tx) => {
                await tx.notes.insert({ id: 500, title: "b" });
              });
            } finally {
              await a.close();
              await b.close();
            }
          });
          for (const [index, name] of names.entries()) {
            const own = index === 0 ? "a" : "b";
            const rows = await direct.unsafe(
              `select count(*)::int as n, count(*) filter (where title <> '${own}')::int as wrong from ${quoteIdent(name)}.notes`,
            );
            expect(rows[0]?.wrong).toBe(0);
            expect(rows[0]?.n).toBe(21);
          }
        } finally {
          for (const name of names)
            await direct.unsafe(`drop schema if exists ${quoteIdent(name)} cascade`);
          await direct.end();
          for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
        }
      },
      60_000,
    ),
  );
}
