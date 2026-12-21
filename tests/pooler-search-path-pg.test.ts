/**
 * R4-01: a namespace client keeps its `search_path` after a reserved connection is released.
 *
 * `tx()`, `batch()`, and `with()` reserve a connection and clear it on release with `RESET ALL`.
 * Through a transaction pooler that reset used to put back the pooler's own `"$user", public`, so
 * the first `tx()` wrote to the namespace and every statement after it wrote to `public`.
 *
 * Two namespace clients (`identity` and `billing`, suffixed per run) share one PgBouncer in
 * transaction mode with one server connection per pool. Each runs five cycles that interleave a
 * plain insert, a `tx()` insert, a plain insert after the transaction, a `batch()`, a `with()`
 * insert, and a plain read. Every row has to be in its own schema and `public` has to stay empty.
 *
 * Layouts:
 * - tracking: PostgreSQL 18 or later, one pooled database, `track_extra_parameters` with
 *   `search_path` (PgBouncer 1.26)
 * - connect query: one pooled database per namespace whose `connect_query` sets the path, any major
 * - direct: no pooler, the same cycles, as the baseline
 * - no tracking: PostgreSQL 18 with a shared pool and no tracking. Nothing is claimed here: the case
 *   records that the client is refused at connect, never that it works
 *
 * A missing `pgbouncer` binary fails these tests where `OKM_REQUIRE_POOLER=1` (the CI pooler job) and
 * is a printed skip elsewhere.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

import { OkmError } from "../src/contracts/error.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { poolerGate, poolerRegistration, withPgbouncer } from "./pgbouncer.js";

const gate = await loadPostgresGate();
const pooler = await poolerGate();

const SETTINGS = sessionSettings({
  userId: { name: "app.ns_user", type: "text" },
});
const app = schema({
  tables: [table("ledger", { id: t.integer().primaryKey(), title: t.text() })],
});

const DRIVERS = [
  { name: "postgres.js", connect: connectPostgres },
  {
    name: "node-postgres",
    connect: connectPg as unknown as typeof connectPostgres,
  },
  { name: "Bun.sql", connect: connectBun as unknown as typeof connectPostgres },
] as const;

type Driver = (typeof DRIVERS)[number];
type Db = ReturnType<typeof connectPostgres<typeof app, typeof SETTINGS>>;

const CYCLES = 5;

/** One step of a cycle. `base` is the first id of the cycle, `ns` the namespace the client is for. */
type Step = (db: Db, ns: string, base: number) => Promise<unknown>;

/** First id of a client's cycle. Each client has its own range, so a stray row never collides. */
const baseOf = (client: number, cycle: number): number => client * 1000 + cycle * 10;

const STEPS: readonly Step[] = [
  (db, ns, base) => db.ledger.insert({ id: base, title: ns }),
  (db, ns, base) =>
    db.tx(async (tx) => {
      await tx.ledger.insert({ id: base + 1, title: ns });
    }),
  (db, ns, base) => db.ledger.insert({ id: base + 2, title: ns }),
  (db, ns, base) =>
    db.batch([
      db.ledger.insert({ id: base + 3, title: ns }),
      db.ledger.insert({ id: base + 4, title: ns }),
    ]),
  (db, ns, base) => db.with({ userId: "u1" }).ledger.insert({ id: base + 5, title: ns }),
];

/** Rows each namespace holds after {@link run}: six per cycle. */
const ROWS = CYCLES * 6;

/** A `.okm` directory that records `name` as the catalog namespace. */
function namespaceDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-pooler-path-"));
  writeFileSync(join(dir, "namespace"), `${name}\n`);
  return dir;
}

/** The server's major version, read once when the file loads. */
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

/** Two namespaces, each with a `ledger`, and an empty `public.ledger` to catch a stray write. */
async function withSchemas(
  body: (names: readonly [string, string], direct: postgres.Sql) => Promise<void>,
): Promise<void> {
  const direct = postgres(primaryUrl(), { max: 1, onnotice: () => {} });
  const stamp = Math.random().toString(36).slice(2, 10);
  const names = [`identity_${stamp}`, `billing_${stamp}`] as const;
  try {
    for (const name of names) {
      await direct.unsafe(`create schema ${quoteIdent(name)}`);
      await direct.unsafe(
        `create table ${quoteIdent(name)}.ledger (id integer primary key, title text not null)`,
      );
    }
    await direct.unsafe("create table public.ledger (id integer primary key, title text not null)");
    await body(names, direct);
  } finally {
    await direct.unsafe("drop table if exists public.ledger");
    for (const name of names) {
      await direct.unsafe(`drop schema if exists ${quoteIdent(name)} cascade`);
    }
    await direct.end({ timeout: 1 });
  }
}

/**
 * Runs the cycles for both clients, step by step, so the two interleave on the pooled server.
 *
 * @returns Reads that did not see the row the client had just written
 */
async function run(
  driver: Driver,
  names: readonly [string, string],
  urls: readonly [string, string],
): Promise<string[]> {
  const dirs = names.map(namespaceDir);
  const clients = names.map((_, index) =>
    driver.connect(urls[index] as string, {
      schema: app,
      session: SETTINGS,
      catalogDir: dirs[index] as string,
      max: 2,
    }),
  );
  const missed: string[] = [];
  try {
    await Promise.all(clients.map((client) => client.connected));
    for (let cycle = 0; cycle < CYCLES; cycle += 1) {
      for (const step of STEPS) {
        for (const [index, db] of clients.entries()) {
          await step(db, names[index] as string, baseOf(index, cycle));
        }
      }
      for (const [index, db] of clients.entries()) {
        const ns = names[index] as string;
        const base = baseOf(index, cycle);
        const rows = await db.ledger.find({ where: { id: base }, limit: 5 });
        if (rows.length !== 1 || rows[0]?.title !== ns) {
          missed.push(`${ns} cycle ${String(cycle)}: read ${String(rows.length)} rows`);
        }
      }
    }
  } finally {
    for (const client of clients) await client.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
  return missed;
}

/** Row counts per schema, from a connection that does not go through the pooler. */
async function expectOwnRows(
  direct: postgres.Sql,
  names: readonly [string, string],
  missed: readonly string[],
): Promise<void> {
  const found: Record<string, string> = {};
  for (const name of [...names, "public"]) {
    const rows = await direct.unsafe(
      `select count(*)::int as n, count(*) filter (where title <> '${name}')::int as wrong from ${quoteIdent(name)}.ledger`,
    );
    found[name] = `${String(rows[0]?.n)} rows, ${String(rows[0]?.wrong)} foreign`;
  }
  const expected: Record<string, string> = { public: "0 rows, 0 foreign" };
  for (const name of names) expected[name] = `${String(ROWS)} rows, 0 foreign`;
  expect({ found, missed }).toEqual({ found: expected, missed: [] });
}

/** URL of `url` with another database name. */
function withDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

const SKIP_TRACKING = `needs PostgreSQL 18 or later, the server is ${String(major)}`;

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: direct connection keeps each namespace across tx, batch, and with`,
    async () => {
      await withSchemas(async (names, direct) => {
        const missed = await run(driver, names, [primaryUrl(), primaryUrl()]);
        await expectOwnRows(direct, names, missed);
      });
    },
    120_000,
  );

  poolerRegistration(pooler, `${driver.name}: pooled layouts`, () => {
    if (major !== undefined && major < 18) {
      console.warn(`SKIPPED ${driver.name} tracking layout: ${SKIP_TRACKING}`);
      test.skip(`${driver.name}: tracking layout (${SKIP_TRACKING})`, () => undefined);
    } else {
      postgresTest(
        gate,
        `${driver.name}: tracking layout keeps each namespace across tx, batch, and with`,
        async () => {
          await withSchemas(async (names, direct) => {
            let missed: string[] = [];
            await withPgbouncer(
              0,
              async (url) => {
                missed = await run(driver, names, [url, url]);
              },
              {
                poolSize: 1,
                lines: "track_extra_parameters = IntervalStyle,search_path",
              },
            );
            await expectOwnRows(direct, names, missed);
          });
        },
        120_000,
      );

      postgresTest(
        gate,
        `${driver.name}: without tracking a shared pool still connects, because statements name their schema`,
        async () => {
          await withSchemas(async (names, direct) => {
            let refused = "";
            await withPgbouncer(
              0,
              async (url) => {
                const dir = namespaceDir(names[0]);
                const db = driver.connect(url, {
                  schema: app,
                  session: SETTINGS,
                  catalogDir: dir,
                });
                try {
                  await db.connected;
                } catch (error) {
                  refused = error instanceof OkmError ? error.code : String(error);
                } finally {
                  await db.close().catch(() => undefined);
                  rmSync(dir, { recursive: true, force: true });
                }
              },
              {
                poolSize: 1,
                lines: "ignore_startup_parameters = search_path,options",
              },
            );
            // The startup path is ignored, and no statement reads it: the check names the schema.
            expect(refused).toBe("");
            const rows = await direct.unsafe(
              `select count(*)::int as n from ${quoteIdent(names[0])}.ledger`,
            );
            expect(rows[0]?.n).toBe(0);
          });
        },
        120_000,
      );
    }

    postgresTest(
      gate,
      `${driver.name}: connect-query layout keeps each namespace across tx, batch, and with`,
      async () => {
        await withSchemas(async (names, direct) => {
          const primary = new URL(primaryUrl());
          const databases = names.map(
            (name) =>
              `${name}_db = host=${primary.hostname} port=${primary.port} dbname=okm user=${decodeURIComponent(primary.username)} password=${decodeURIComponent(primary.password)} connect_query='SET search_path TO ${quoteIdent(name)}'`,
          );
          let missed: string[] = [];
          await withPgbouncer(
            0,
            async (url) => {
              missed = await run(
                driver,
                names,
                names.map((name) => withDatabase(url, `${name}_db`)) as [string, string],
              );
            },
            {
              poolSize: 1,
              databases: databases.join("\n"),
              lines: "ignore_startup_parameters = search_path,options",
            },
          );
          await expectOwnRows(direct, names, missed);
        });
      },
      120_000,
    );
  });
}
