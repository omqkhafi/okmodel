/**
 * Every managed role besides the migration role can read `okm_meta`.
 *
 * `connect()` reads the stored catalog hash at startup. The app role had `SELECT` on the
 * ledger head table, and the reporting role did not, so `connect()` as a reporting role
 * failed every query with `42501 permission denied for table okm_meta`.
 */

import { expect } from "bun:test";
import { randomBytes } from "node:crypto";

import { quoteIdent } from "../src/dialects/pg/quote.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withProject, type Project } from "./closed-loop.js";

const gate = await loadPostgresGate();

const SCHEMA = `import { schema, table, t } from "okmodel/pg";
export default schema({ tables: [table("people", { id: t.identity(), email: t.text() })] });
`;

type Names = { readonly mig: string; readonly app: string; readonly report: string };

/** Creates the three roles, applies the schema with them, and hands the project to a body. */
async function appliedWithRoles(
  namespace: string | undefined,
  body: (context: {
    readonly project: Project;
    readonly sql: ReturnType<typeof openPostgres>;
    readonly names: Names;
    readonly url: string;
  }) => Promise<void>,
): Promise<void> {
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
    await sql.unsafe(`grant create on database ${quoteIdent(dbname)} to ${quoteIdent(names.mig)}`);
    const home = namespace ?? "public";
    if (namespace !== undefined) {
      await sql.unsafe(`create schema ${quoteIdent(namespace)}`);
    }
    await sql.unsafe(`alter schema ${quoteIdent(home)} owner to ${quoteIdent(names.mig)}`);
    await withProject(
      database.url,
      {
        "schema.ts": SCHEMA,
        "okmodel.config.ts": `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: process.env.DATABASE_URL!,${namespace === undefined ? "" : `\n  namespace: ${JSON.stringify(namespace)},`}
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
        await body({ project, sql, names, url: database.url });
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
}

postgresTest(
  gate,
  "okm migrate apply grants the reporting role SELECT on okm_meta, and connect() as that role works",
  async () => {
    await appliedWithRoles(undefined, async ({ project, sql, names, url }) => {
      const granted = await sql`
        select has_table_privilege(${names.report}, 'okm_meta', 'select') as report,
               has_table_privilege(${names.report}, 'okm_meta', 'insert') as writes`;
      expect(granted[0]).toEqual({ report: true, writes: false });
      const asReport = new URL(url);
      asReport.username = names.report;
      asReport.password = "secret";
      const ran = await project.script(`import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(${JSON.stringify(asReport.toString())}, { schema: app, requireMeta: true });
await db.connected;
console.log("connected");
`);
      expect(ran.status, ran.out).toBe(0);
      expect(ran.out).toContain("connected");
    });
  },
  240_000,
);

postgresTest(
  gate,
  "with a configured namespace the reporting and app roles get SELECT on that namespace's okm_meta",
  async () => {
    await appliedWithRoles("ledger_ns", async ({ sql, names }) => {
      const granted = await sql`
        select has_table_privilege(${names.report}, 'ledger_ns.okm_meta', 'select') as report,
               has_table_privilege(${names.app}, 'ledger_ns.okm_meta', 'select') as app,
               has_table_privilege(${names.report}, 'ledger_ns.okm_meta', 'insert') as writes`;
      expect(granted[0]).toEqual({ report: true, app: true, writes: false });
    });
  },
  240_000,
);
