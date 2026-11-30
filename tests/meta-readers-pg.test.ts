/**
 * Every managed role besides the migration role can read `okm_meta`.
 *
 * `connect()` reads the stored catalog hash at startup. The app role had `SELECT` on the
 * ledger head table, and the reporting role did not, so `connect()` as a reporting role
 * failed every query with `42501 permission denied for table okm_meta`.
 */

import { expect } from "bun:test";
import { randomBytes } from "node:crypto";

import { quoteIdent } from "../src/dialects/pg/ddl.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const SCHEMA = `import { schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("people", { id: t.identity(), email: t.text() })] });
`;

postgresTest(
  gate,
  "okm migrate apply grants the reporting role SELECT on okm_meta, and connect() as that role works",
  async () => {
    const id = randomBytes(4).toString("hex");
    const names = { mig: `okm_mr_mig_${id}`, app: `okm_mr_app_${id}`, report: `okm_mr_rep_${id}` };
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create role ${quoteIdent(names.mig)} nosuperuser nocreatedb nocreaterole`);
      for (const role of [names.app, names.report]) {
        await sql.unsafe(
          `create role ${quoteIdent(role)} login password 'secret' nosuperuser nocreatedb nocreaterole`,
        );
      }
      const dbname = new URL(database.url).pathname.slice(1);
      await sql.unsafe(
        `grant create on database ${quoteIdent(dbname)} to ${quoteIdent(names.mig)}`,
      );
      await sql.unsafe(`alter schema public owner to ${quoteIdent(names.mig)}`);
      await withProject(
        database.url,
        {
          "schema.ts": SCHEMA,
          "okmodel.config.ts": `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: process.env.DATABASE_URL!,
  roles: {
    migration: { name: ${JSON.stringify(names.mig)} },
    app: { name: ${JSON.stringify(names.app)} },
    reporting: { name: ${JSON.stringify(names.report)} },
  },
});
`,
        },
        async (project) => {
          for (const argv of [
            ["generate", "init"],
            ["migrate", "apply"],
          ]) {
            const ran = await project.run(argv);
            expect(ran.status, `${argv.join(" ")}: ${ran.out}`).toBe(0);
          }
          const granted = await sql`
            select has_table_privilege(${names.report}, 'okm_meta', 'select') as report,
                   has_table_privilege(${names.report}, 'okm_meta', 'insert') as writes`;
          expect(granted[0]).toEqual({ report: true, writes: false });
          const url = new URL(database.url);
          url.username = names.report;
          url.password = "secret";
          const ran = await project.script(`import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(${JSON.stringify(url.toString())}, { schema: app, requireMeta: true });
await db.connected;
console.log("connected");
`);
          expect(ran.status, ran.out).toBe(0);
          expect(ran.out).toContain("connected");
        },
      );
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
      const cleanup = openPostgres();
      try {
        for (const role of Object.values(names)) {
          await cleanup.unsafe(`drop role if exists ${quoteIdent(role)}`);
        }
      } finally {
        await cleanup.end({ timeout: 5 });
      }
    }
  },
  240_000,
);
