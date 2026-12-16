/**
 * A bytea read on a server whose `bytea_output` is `escape` fails with OKM1210 and keeps the
 * stored bytes out of the message.
 *
 * Real PostgreSQL on postgres.js, node-postgres, and Bun.sql; PGlite always runs. The server
 * hands the client `escape` text, which the hex codec refuses. The message names the table, the
 * column, and the setting to check, and never the value: it reaches logs.
 */

import { expect, test } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgres } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const files = table("files", {
  id: t.integer().primaryKey(),
  body: t.bytea(),
  extra: t.bytea().nullable(),
});
const app = schema({ casing: "snake", tables: [files] });

/** What the row stores. `escape` output prints it as is, so every part of it is a leak. */
const STORED = new TextEncoder().encode("secret-token-7f3a");
const HEX = Buffer.from(STORED).toString("hex");
const FRAGMENTS = ["secret", "token", "7f3a", HEX.slice(0, 14)];

test("pglite names the table, the column, and bytea_output, and not the stored bytes", async () => {
  const pool = await openPglite();
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
    const db = await connectPglite(pool, { schema: app });
    await db.files.insert({ id: 1, body: STORED });
    expect(await db.files.one({ where: { id: 1 } })).toMatchObject({ body: STORED });
    await pool.execute("set bytea_output = 'escape'");
    await expectHidden(db.files.one({ where: { id: 1 } }));
    await db.close();
  } finally {
    await pool.close();
  }
});

for (const driver of ["postgresjs", "pg", "bun"] as const) {
  postgresTest(
    gate,
    `${driver} names the table, the column, and bytea_output, and not the stored bytes`,
    async () => {
      const isolated = await createIsolatedDatabase();
      try {
        const admin = openAdmin(isolated.url);
        try {
          for (const statement of renderCatalog(app.catalog, "public")) {
            await admin.unsafe(statement);
          }
          await admin.unsafe(`insert into files (id, body) values (1, '\\x${HEX}')`);
          // A database setting reaches every session the driver opens from here on.
          await admin.unsafe(
            `alter database ${databaseOf(isolated.url)} set bytea_output = 'escape'`,
          );
        } finally {
          await admin.end({ timeout: 5 });
        }
        const db = connectDriver(driver, isolated.url);
        try {
          await db.connected;
          await expectHidden(db.files.one({ where: { id: 1 } }));
          await expectHidden(db.files.find({ where: { id: 1 }, limit: 5 }));
        } finally {
          await db.close();
        }
      } finally {
        await isolated.close();
      }
    },
    60_000,
  );
}

function databaseOf(url: string): string {
  return new URL(url).pathname.slice(1);
}

function connectDriver(driver: "postgresjs" | "pg" | "bun", url: string) {
  if (driver === "postgresjs") {
    return connectPostgres(openPostgres({ url, max: 1 }), { schema: app });
  }
  if (driver === "pg") return connectPg(openPg({ url, max: 1 }), { schema: app });
  return connectBun(openBun({ url, max: 1 }), { schema: app });
}

async function expectHidden(pending: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await pending;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OkmError);
  const error = caught as OkmError;
  expect(error.code).toBe("OKM1210");
  expect(error.message).toBe(
    "Column files.body: bytea read from the server must be \\x followed by an even number of hex digits, and the server setting bytea_output must be hex. The value is not shown.",
  );
  expect(error.table).toBe("files");
  expect(error.columns).toEqual(["body"]);
  expect(error.fix.summary).toContain("bytea_output");
  for (const fragment of FRAGMENTS) expect(error.message).not.toContain(fragment);
  expect(JSON.stringify(error.fix)).not.toContain("secret");
}
