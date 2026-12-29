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
import { OkmError } from "../src/contracts/error.js";
import { quoteIdent, quoteLiteral } from "../src/dialects/pg/quote.js";
import { col, jsonText } from "../src/dialects/pg/expr/index.js";
import { inc, index, schema, t, table } from "../src/dialects/pg/index.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { versionSql } from "../src/runtime/server-check.js";
import { createSchemaIfMissing } from "../src/dialects/pg/create-schema.js";
import { extensionSearchPathSql } from "../src/tooling/migrate/extensions.js";
import type { MigrateConfig } from "../src/tooling/migrate/config.js";
import { readSiblingRuns } from "../src/tooling/migrate/sibling-runs.js";
import { loadPostgresGate } from "../packages/harness/src/postgres-test.js";
import { loadStringsOff, stringsTest } from "../packages/harness/src/strings-off.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();
const stringsOff = await loadStringsOff(gate);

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
  id: t.id(),
  label: t.text().default(TRICKY).comment(TRICKY),
  kind: t.text().picklist([TRICKY, OTHER]),
});
const app = schema({ casing: "snake", tables: [items] });

for (const setting of ["on", "off"] as const) {
  stringsTest(
    gate,
    stringsOff,
    setting,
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

/** A backslash that is also a `b` escape, then a quote: unreadable if either is left alone. */
const NAME = String.raw`a\b'c`;

for (const setting of ["on", "off"] as const) {
  stringsTest(
    gate,
    stringsOff,
    setting,
    `a schema name with a backslash and a quote works in the startup query, the create-schema step, the extension path and the sibling read with standard_conforming_strings ${setting}`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      try {
        // A new connection of this database starts with the setting, including the one `readSiblingRuns` opens.
        const name = new URL(database.url).pathname.slice(1);
        await admin.unsafe(`alter database ${name} set standard_conforming_strings = ${setting}`);
      } finally {
        await admin.end({ timeout: 5 });
      }
      const sql = openPostgres(database.url);
      try {
        const [state] = await sql<{ value: string }[]>`
          select current_setting('standard_conforming_strings') as value
        `;
        expect(state?.value).toBe(setting);

        // createSchemaIfMissing: creates it, then finds it.
        await sql.unsafe(createSchemaIfMissing(NAME));
        await sql.unsafe(createSchemaIfMissing(NAME));
        const found = await sql`select 1 from pg_namespace where nspname = ${NAME}`;
        expect(found.length).toBe(1);

        // versionSql: the relation is a literal twice, once inside query_to_xml.
        const absent = await sql.unsafe(versionSql(NAME)).values();
        expect(absent[0]?.[2]).toBeNull();
        await sql.unsafe(
          `create table ${quoteIdent(NAME)}.okm_meta (id text primary key, catalog_hash text)`,
        );
        await sql.unsafe(`insert into ${quoteIdent(NAME)}.okm_meta values ('head', 'h1')`);
        const present = await sql.unsafe(versionSql(NAME)).values();
        expect(present[0]?.[2]).toBe("h1");

        // The extension schema joins the session search path as one quoted name.
        const append = extensionSearchPathSql(
          `create extension if not exists citext schema ${quoteIdent(NAME)}`,
          "public",
        );
        expect(append).toBeDefined();
        await sql.unsafe(append ?? "");
        const [path] = await sql<{ path: string }[]>`select current_setting('search_path') as path`;
        expect(path?.path.endsWith(`, ${quoteIdent(NAME)}`)).toBe(true);

        // The sibling read finds the history table of that namespace.
        await sql.unsafe(
          `create table ${quoteIdent(NAME)}.okm_history (migration_id text not null)`,
        );
        await sql.unsafe(
          `insert into ${quoteIdent(NAME)}.okm_history values ('provisioned@0001_init')`,
        );
        const runs = await readSiblingRuns({
          database: database.url,
          namespace: NAME,
        } as unknown as MigrateConfig);
        expect(runs.unread).toEqual([]);
        expect([...(runs.ran.get("default") ?? [])]).toEqual(["0001_init"]);
      } finally {
        await sql.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );

  stringsTest(
    gate,
    stringsOff,
    setting,
    `an expression index on a json key with a backslash and a quote keeps the key with standard_conforming_strings ${setting}`,
    async () => {
      const database = await createIsolatedDatabase();
      const sql = openPostgres(database.url);
      try {
        await sql.unsafe(`set standard_conforming_strings = ${setting}`);
        const docs = table(
          "docs",
          { id: t.integer().primaryKey(), data: t.jsonb() },
          { indexes: () => [index(jsonText(col("data"), NAME))] },
        );
        const built = schema({ tables: [docs] });
        for (const step of planMigration({ before: catalog([]), after: built.catalog, name: "x" })
          .steps) {
          await sql.unsafe(step.sql);
        }
        const document = quoteLiteral(JSON.stringify({ [NAME]: "v" }));
        await sql.unsafe(`insert into docs (id, data) values (1, ${document}::jsonb)`);
        const [hit] = await sql<{ id: number }[]>`select id from docs where (data->>${NAME}) = 'v'`;
        expect(hit?.id).toBe(1);
        // The index expression is the same key, so the planner uses it for this lookup.
        await sql.unsafe(`set enable_seqscan = off`);
        const plan = await sql.unsafe(
          `explain select id from docs where (data->>${quoteLiteral(NAME)}) = 'v'`,
        );
        expect(plan.map((row) => String(row["QUERY PLAN"])).join("\n")).toContain("docs_expr_idx");
      } finally {
        await sql.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );

  stringsTest(
    gate,
    stringsOff,
    setting,
    `inc() on a bigint column named with a backslash and a quote reports that column with standard_conforming_strings ${setting}`,
    async () => {
      const ledger = table("ledger", {
        id: t.integer().primaryKey(),
        [NAME]: t.bigint({ as: "number" }).nullable(),
      });
      const app = schema({ tables: [ledger] });
      const database = await createIsolatedDatabase();
      const admin = openPostgres(database.url);
      try {
        const name = new URL(database.url).pathname.slice(1);
        await admin.unsafe(`alter database ${name} set standard_conforming_strings = ${setting}`);
      } finally {
        await admin.end({ timeout: 5 });
      }
      const sql = openPostgres(database.url);
      const db = connectPostgres(database.url, { schema: app, max: 1 });
      try {
        for (const statement of renderCatalog(app.catalog, "public")) await sql.unsafe(statement);
        await db.connected;
        await db.ledger.insert({ id: 1, [NAME]: Number.MAX_SAFE_INTEGER } as never);
        let refused: unknown;
        try {
          await db.ledger.update({ where: { id: 1 }, set: { [NAME]: inc(1) } as never });
        } catch (error) {
          refused = error;
        }
        expect((refused as OkmError | undefined)?.code).toBe("OKM1210");
        expect((refused as OkmError).message).toContain(NAME);
      } finally {
        await db.close();
        await sql.end({ timeout: 5 });
        await database.close();
      }
    },
    60_000,
  );
}
