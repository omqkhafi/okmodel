/**
 * Two application processes behind one transaction-mode pooler, both with `prepared: named()`.
 *
 * PgBouncer with `max_prepared_statements` 0 passes a statement name through to whichever
 * server connection the transaction lands on, and does not track it. A reader of rows `k0` to
 * `k7` and a deleter of ids that do not exist share two server connections. When both
 * processes build the same first statement name, the reader's cached `Bind` can reach the
 * deleter's `DELETE` and run it with the reader's key: no error, and the rows are gone.
 *
 * The test spawns the two processes (`tests/named-collision.worker.ts`) per adapter. postgres.js
 * carries a random part in its names and is the control. Bun.sql names statements `P0`, `P1`, ...
 * per connection, so it relies on the endpoint check of its named client
 * (`decision:bun-named-statements-probe-for-a-shared-server-connection`). After the run all eight
 * rows exist and the reader has no miss.
 *
 * Needs Docker for PgBouncer. `bun run db:up`, then
 * `REQUIRE_DOCKER=1 bun test tests/named-collision-pg.test.ts`.
 */

import { expect } from "bun:test";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { PGBOUNCER_IMAGES, startPgbouncer } from "../packages/harness/src/pgbouncer.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";

const gate = await loadPostgresGate();

const kv = table("kv", { id: t.text().primaryKey(), note: t.text().nullable() });
const app = schema({ casing: "snake", tables: [kv] });

type Summary = {
  readonly hits: number;
  readonly misses: number;
  readonly failures: readonly string[];
};

/** Runs one worker process and reads its summary line. */
async function worker(
  adapter: string,
  role: "read" | "delete",
  url: string,
  seconds: number,
): Promise<Summary> {
  const child = Bun.spawn(
    ["bun", "tests/named-collision.worker.ts", adapter, role, url, String(seconds)],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  const line = out.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as Summary;
  } catch {
    throw new Error(
      `worker ${adapter}/${role} printed no summary.\nstdout: ${out}\nstderr: ${err}`,
    );
  }
}

/** Both processes through one pooler, and the rows left in the database afterwards. */
async function through(
  adapter: string,
  version: keyof typeof PGBOUNCER_IMAGES,
  maxPrepared: number,
  port: number,
): Promise<{ reader: Summary; deleter: Summary; rows: number }> {
  const database = await createIsolatedDatabase();
  const admin = openAdmin(database.url);
  const pooler = await startPgbouncer(version, maxPrepared, port, database.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    await admin.unsafe(
      "insert into kv (id, note) select 'k' || g, 'n' || g from generate_series(0, 7) g",
    );
    const [reader, deleter] = await Promise.all([
      worker(adapter, "read", pooler.url, 5),
      worker(adapter, "delete", pooler.url, 5),
    ]);
    const [{ n }] = (await admin.unsafe("select count(*)::int as n from kv")) as unknown as [
      { n: number },
    ];
    return { reader, deleter, rows: n };
  } finally {
    await pooler.stop();
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

const ADAPTERS = [
  ["pg", 65051],
  ["neon", 65052],
  ["postgresjs", 65053],
  ["bun", 65054],
] as const;

for (const [adapter, port] of ADAPTERS) {
  postgresTest(
    gate,
    `${adapter}: two processes behind PgBouncer 1.22 (max_prepared_statements 0) never run each other's statement`,
    async () => {
      const { reader, deleter, rows } = await through(adapter, "1.22", 0, port);
      // The reader answers every call and the deleter's ids never existed, so all eight rows stay.
      expect(rows).toBe(8);
      expect(reader.failures).toEqual([]);
      expect(deleter.failures).toEqual([]);
      expect(reader.misses).toBe(0);
      expect(reader.hits).toBeGreaterThan(0);
      expect(deleter.hits).toBeGreaterThan(0);
    },
    120_000,
  );
}

postgresTest(
  gate,
  "pg: with max_prepared_statements 200 the same two processes are correct and named",
  async () => {
    const { reader, rows } = await through("pg", "1.22", 200, 65055);
    expect(rows).toBe(8);
    expect(reader.failures).toEqual([]);
    expect(reader.misses).toBe(0);
    expect(reader.hits).toBeGreaterThan(0);
  },
  120_000,
);
