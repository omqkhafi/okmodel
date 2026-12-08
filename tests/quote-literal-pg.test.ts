/**
 * `quoteLiteral` reads the same under either `standard_conforming_strings` (FX7 item 5).
 *
 * A value with a backslash is an `E'...'` string with the backslashes doubled. A value without one
 * is the plain literal it always was, so no plan, catalog hash or golden moves for it. Real Postgres:
 * a default, a comment and a picklist check that hold a quote, a backslash and a semicolon come back
 * unchanged through the DDL, with the setting on and off.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { introspectSchema } from "../src/dialects/pg/introspect.js";
import { catalogQuery, sealAuthored } from "../src/tooling/migrate/drift.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { quoteLiteral } from "../src/dialects/pg/quote.js";
import { id, schema, table, text } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

/** A quote, a backslash that could read as an escape, a doubled backslash, and a semicolon. */
const TRICKY = String.raw`it's a\nb \\ c; drop table x; --`;
const OTHER = "plain";

test("a value without a backslash is the plain literal it always was", () => {
  for (const value of ["", "plain", "it's", "a;b", "$1", "?", '"q"', "tab\there", "e'x"]) {
    expect(quoteLiteral(value)).toBe(`'${value.replaceAll("'", "''")}'`);
  }
});

test("a value with a backslash is an E string with every backslash doubled", () => {
  expect(quoteLiteral(String.raw`a\b`)).toBe(String.raw`E'a\\b'`);
  expect(quoteLiteral(String.raw`\\`)).toBe(String.raw`E'\\\\'`);
  expect(quoteLiteral(String.raw`it's\n`)).toBe(String.raw`E'it''s\\n'`);
  expect(quoteLiteral("\\")).toBe(String.raw`E'\\'`);
});

const items = table("items", {
  id: id(),
  label: text().default(TRICKY).comment(TRICKY),
  kind: text().picklist([TRICKY, OTHER]),
});
const app = schema({ casing: "snake", tables: [items] });

for (const setting of ["on", "off"] as const) {
  postgresTest(
    gate,
    `a default, a comment and a check keep a quote, a backslash and a semicolon with standard_conforming_strings ${setting}`,
    async () => {
      const database = await createIsolatedDatabase();
      const sql = openPostgres(database.url);
      try {
        await sql.unsafe(`set standard_conforming_strings = ${setting}`);
        const [state] = await sql<{ value: string }[]>`
          select current_setting('standard_conforming_strings') as value
        `;
        expect(state?.value).toBe(setting);

        // The planner is the DDL path that writes the default, the comment and the check.
        const created = planMigration({ before: catalog([]), after: app.catalog, name: "create" });
        for (const step of created.steps) await sql.unsafe(step.sql);

        // The default: a row that names no label reads the value back.
        await sql.unsafe(`insert into items (kind) values ($1)`, [OTHER]);
        const [row] = await sql<{ label: string }[]>`select label from items`;
        expect(row?.label).toBe(TRICKY);

        // The comment on the column.
        const [comment] = await sql<{ text: string | null }[]>`
          select col_description('items'::regclass, attnum) as text
          from pg_attribute where attrelid = 'items'::regclass and attname = 'label'
        `;
        expect(comment?.text).toBe(TRICKY);

        // The check: the value is allowed, and a near miss is refused.
        await sql.unsafe(`insert into items (kind) values ($1)`, [TRICKY]);
        let refused: unknown;
        try {
          await sql.unsafe(`insert into items (kind) values ($1)`, [TRICKY.replace(";", ":")]);
        } catch (error) {
          refused = error;
        }
        expect((refused as { code?: string } | undefined)?.code).toBe("23514");
        const [count] = await sql<{ n: string }[]>`select count(*)::text as n from items`;
        expect(count?.n).toBe("2");

        // The next plan reads the database back and has nothing to change. The server reprints the
        // declared expressions first, as every command that compares does.
        const live = await introspectSchema(catalogQuery(sql), "public", "public");
        const sealed = await sealAuthored(catalogQuery(sql), app.catalog);
        const again = planMigration({ before: live, after: sealed, name: "again" });
        expect(again.steps.map((step) => step.sql)).toEqual([]);
      } finally {
        await sql.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}
