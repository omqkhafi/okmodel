/**
 * A unique object's key is the stored constraint name.
 *
 * Changing the key plans `RENAME CONSTRAINT`. It does not drop and add.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { introspectSchema, type CatalogQuery } from "../src/dialects/pg/introspect.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "renaming a unique key renames the constraint and keeps the rows",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const first = schema({
        tables: [
          table(
            "logins",
            { email: t.text(), provider: t.text() },
            { unique: { login: ["email", "provider"] } },
          ),
        ],
      });
      await apply(sql, renderCatalog(first.catalog, schemaName));
      await sql.unsafe(
        `insert into ${q(schemaName)}.logins (email, provider) values ('a@b.co', 'google')`,
      );
      const names = await sql.unsafe<{ conname: string }[]>(
        `select conname from pg_constraint where conrelid = '${schemaName}.logins'::regclass and contype = 'u'`,
      );
      expect(names.map((row) => row.conname)).toEqual(["login"]);

      const next = schema({
        tables: [
          table(
            "logins",
            { email: t.text(), provider: t.text() },
            { unique: { session: ["email", "provider"] } },
          ),
        ],
      });
      const before = await introspectSchema(queryOf(sql), schemaName, "public");
      const plan = planMigration({
        before,
        after: next.catalog,
        schema: schemaName,
        name: "rename-login",
      });
      const text = plan.steps.map((step) => step.sql).join("\n");
      expect(text.toLowerCase()).toContain("rename constraint");
      expect(text.toLowerCase()).not.toContain("drop constraint");
      expect(text.toLowerCase()).not.toContain("add constraint");
      await apply(
        sql,
        plan.steps.map((step) => step.sql),
      );
      const renamed = await sql.unsafe<{ conname: string }[]>(
        `select conname from pg_constraint where conrelid = '${schemaName}.logins'::regclass and contype = 'u'`,
      );
      expect(renamed.map((row) => row.conname)).toEqual(["session"]);
      const rows = await sql.unsafe<{ email: string }[]>(
        `select email from ${q(schemaName)}.logins`,
      );
      expect(rows.map((row) => row.email)).toEqual(["a@b.co"]);
    });
  },
  30_000,
);

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
  };
}

async function apply(sql: Sql, statements: readonly string[]): Promise<void> {
  for (const statement of statements) await sql.unsafe(statement);
}

function q(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
