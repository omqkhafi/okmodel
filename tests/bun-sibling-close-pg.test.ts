/**
 * A Bun.sql transaction survives a sibling connection closing, and a killed
 * reserved backend still fails closed (decision:bun-sql-cancels-and-honours-timeouts).
 *
 * The pool-wide close counter used to fail the next statement of an open
 * transaction with 08006 whenever any pool connection idled out.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import {
  createIsolatedDatabase,
  openPostgres,
  withPostgresSchema,
} from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { open } from "../src/adapters/pg/bunsql.js";
import { connect } from "../src/runtime/pg/bun.js";

const gate = await loadPostgresGate();

const notes = table("notes", {
  id: t.id({ supplied: true }),
  title: t.text(),
});
const app = schema({ casing: "snake", tables: [notes] });
const ONE = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c01";
const TWO = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c02";

postgresTest(
  gate,
  "a commit succeeds after sibling connections idle out mid-transaction",
  async () => {
    await withPostgresSchema(async (admin, schemaName) => {
      for (const statement of renderCatalog(app.catalog, schemaName)) {
        await admin.unsafe(statement);
      }
      const pool = open({ url: primaryUrl(), searchPath: schemaName, max: 4, idleTimeout: "1s" });
      const db = connect(pool, { schema: app });
      try {
        await db.connected;
        // Open sibling connections, so there is something to idle out.
        await Promise.all([0, 1, 2].map(() => pool.execute("select pg_sleep(0.2)")));
        await db.tx(async (tx) => {
          await tx.notes.insert({ id: ONE, title: "kept" });
          await Bun.sleep(3_000);
          await tx.notes.insert({ id: TWO, title: "also kept" });
        });
        const rows = await admin.unsafe(`select id from ${schemaName}.notes order by id`);
        expect(rows.map((row) => row.id)).toEqual([ONE, TWO]);
      } finally {
        await db.close();
        await pool.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a killed reserved backend fails 08006 and never runs on a new connection",
  async () => {
    // Its own database: the kill below must not reach another file's transaction.
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      for (const statement of renderCatalog(app.catalog, "public")) {
        await admin.unsafe(statement);
      }
      const pool = open({ url: database.url, max: 2 });
      const db = connect(pool, { schema: app });
      try {
        await db.connected;
        let thrown: unknown;
        try {
          await db.tx(async (tx) => {
            await tx.notes.insert({ id: ONE, title: "lost" });
            await admin.unsafe(
              "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'okmodel' and datname = current_database() and state = 'idle in transaction' and pid <> pg_backend_pid()",
            );
            await Bun.sleep(100);
            await tx.notes.insert({ id: TWO, title: "never" });
          });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(OkmError);
        expect((thrown as OkmError).kind).toBe("unavailable");
        const rows = await admin.unsafe("select id from notes");
        expect(rows.length).toBe(0);
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);
