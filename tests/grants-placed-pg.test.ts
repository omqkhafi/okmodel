/**
 * Grants of views, materialized views, functions, and procedures follow the
 * namespace the object is placed in, as sequence grants do.
 *
 * `schema()` remembers each declared `grants` option under the schema it
 * compiles, which is `public`. `placeCatalog` then moves the object into the
 * namespace from `defineConfig`. The role pass reads the option under the
 * object's new schema, so the declaration has to move with it.
 *
 * The role `auditor` is not `app`: `app` gets baseline privileges on every
 * object, so a lost declaration would hide behind them. Nothing grants
 * `auditor` anything unless the declared `grants` reaches it.
 *
 * NEON_* and SUPABASE_* are ignored. The topology URL is the local primary.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { fn } from "../src/dialects/pg/fn/index.js";
import { schema, sql as sqlText, t, table } from "../src/dialects/pg/index.js";
import { introspectSchema, type CatalogQuery } from "../src/dialects/pg/introspect.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { materializedView, view } from "../src/dialects/pg/view/index.js";
import { sealViews } from "../src/dialects/pg/view/scratch.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";
import { liveIntrospectOptions } from "../src/tooling/migrate/drift.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("NEON_") || key.startsWith("SUPABASE_")) delete process.env[key];
}

const gate = await loadPostgresGate();

const NAMESPACE = "billing";

const notes = table("notes", { id: t.identity(), title: t.text() });

/** One declared object with a grant for `auditor`, and the question that proves it reached Postgres. */
type Case = {
  readonly kind: string;
  readonly declare: () => Catalog;
  /** SQL that returns one boolean column: does `$ROLE` hold the declared privilege. */
  readonly allowed: string;
  /** SQL that returns one boolean column: does `$ROLE` hold a privilege nobody granted. */
  readonly refused: string;
};

/** Whether `$ROLE` is a named grantee of `EXECUTE` on the routine. PUBLIC holds it by default, so the ACL is read. */
function executeAcl(routine: string): string {
  return `select exists (
    select 1 from pg_proc p
    cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    join pg_roles r on r.oid = a.grantee
    where p.oid = '${NAMESPACE}.${routine}'::regprocedure
      and r.rolname = '$ROLE' and a.privilege_type = 'EXECUTE'
  ) as ok`;
}

const CASES: readonly Case[] = [
  {
    kind: "view",
    declare: () =>
      schema({
        tables: [notes],
        views: [
          view("notes_v", { tables: [notes], grants: { auditor: ["select"] } }, (q) =>
            q.notes.find({ select: ["id", "title"] }),
          ),
        ],
      }).catalog,
    allowed: `select has_table_privilege('$ROLE', '${NAMESPACE}.notes_v', 'SELECT') as ok`,
    refused: `select has_table_privilege('$ROLE', '${NAMESPACE}.notes_v', 'INSERT') as ok`,
  },
  {
    kind: "materialized view",
    declare: () =>
      schema({
        tables: [notes],
        views: [
          materializedView("notes_m", { tables: [notes], grants: { auditor: "read" } }, (q) =>
            q.notes.find({ select: ["id", "title"] }),
          ),
        ],
      }).catalog,
    allowed: `select has_table_privilege('$ROLE', '${NAMESPACE}.notes_m', 'SELECT') as ok`,
    refused: `select has_table_privilege('$ROLE', '${NAMESPACE}.notes_m', 'INSERT') as ok`,
  },
  {
    kind: "function",
    declare: () =>
      schema({
        tables: [],
        functions: [
          fn("answer", {
            returns: t.integer(),
            language: "sql",
            grants: { auditor: ["execute"] },
            body: sqlText`select 1`,
          }),
        ],
      }).catalog,
    allowed: executeAcl("answer()"),
    refused: executeAcl("answer()"),
  },
  {
    kind: "procedure",
    declare: () =>
      schema({
        tables: [],
        functions: [
          fn("close_month", {
            kind: "procedure",
            language: "plpgsql",
            grants: { auditor: ["execute"] },
            body: sqlText`begin null; end`,
          }),
        ],
      }).catalog,
    allowed: executeAcl("close_month()"),
    refused: executeAcl("close_month()"),
  },
];

for (const item of CASES) {
  postgresTest(
    gate,
    `${item.kind} grants follow the namespace: present after apply, no drift, empty second plan`,
    async () => {
      const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
      const names = {
        migration: `gp_mig_${suffix}`,
        app: `gp_app_${suffix}`,
        auditor: `gp_aud_${suffix}`,
        other: `gp_oth_${suffix}`,
      };
      const roles = {
        migration: { name: names.migration },
        app: { name: names.app },
        auditor: { name: names.auditor },
      };
      const database = await createIsolatedDatabase();
      const sql = openPostgres(database.url);
      try {
        for (const name of Object.values(names)) await sql.unsafe(`create role ${quote(name)}`);
        await sql.unsafe(`create schema ${quote(NAMESPACE)}`);
        const placed = placeCatalog(item.declare(), NAMESPACE, new Map());
        const declared = attachRoles(placed, roles);

        // Before: the plan carries a grant for `auditor` on the placed object.
        const first = planMigration({
          before: catalog([]),
          after: declared,
          name: "apply",
          schema: NAMESPACE,
        });
        const auditorSteps = first.steps.filter(
          (step) => /^grant /i.test(step.sql) && step.sql.includes(quote(names.auditor)),
        );
        expect(auditorSteps.length).toBeGreaterThan(0);
        // The role also gets USAGE on the namespace, or the grant on the object is unreachable.
        expect(auditorSteps.map((step) => step.sql)).toContain(
          `grant usage on schema ${quote(NAMESPACE)} to ${quote(names.auditor)}`,
        );
        for (const step of auditorSteps.filter((item) => !item.sql.includes("on schema"))) {
          expect(step.sql).toContain(`"${NAMESPACE}".`);
        }
        await sql.begin(async (tx) => {
          await tx.unsafe(`set local search_path to ${quote(NAMESPACE)}, public`);
          for (const step of first.steps) await tx.unsafe(step.sql);
        });

        // After: Postgres holds the declared privilege and not an undeclared one.
        expect(await flag(sql, item.allowed.replaceAll("$ROLE", names.auditor))).toBe(true);
        const stranger =
          item.kind === "view" || item.kind === "materialized view" ? names.auditor : names.other;
        expect(await flag(sql, item.refused.replaceAll("$ROLE", stranger))).toBe(false);

        // No drift: what the database holds is what the declaration says. The
        // connection reads under the namespace, as the CLI's does.
        await sql.unsafe(`set search_path to ${quote(NAMESPACE)}, public`);
        const live = await sealViews(
          queryOf(sql),
          await introspectSchema(
            queryOf(sql),
            NAMESPACE,
            NAMESPACE,
            liveIntrospectOptions(roles, declared),
          ),
          NAMESPACE,
        );
        const again = planMigration({
          before: live,
          after: await sealViews(queryOf(sql), declared, NAMESPACE),
          name: "again",
          schema: NAMESPACE,
        });
        expect(again.steps.map((step) => step.sql)).toEqual([]);
      } finally {
        await sql.end({ timeout: 5 });
        await database.close();
        await dropRoles(Object.values(names));
      }
    },
    180_000,
  );
}

postgresTest(
  gate,
  "through the CLI, grants on every kind follow the namespace and check and verify find no drift",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      // The loop applies as its migration role. That role owns the namespace, so it can build in it.
      await sql.unsafe("create role okm_docs_migrator").catch(() => undefined);
      await sql.unsafe(`create schema ${quote(NAMESPACE)} authorization okm_docs_migrator`);
      const outcome = await closedLoop(
        `import { fn } from "okmodel/fn";
import { schema, sql, table, t } from "okmodel/pg";
import { materializedView, view } from "okmodel/view";
const notes = table("notes", { id: t.identity(), title: t.text() });
const listed = view("notes_v", { tables: [notes], grants: { reader: ["select"] } }, (q) => q.notes.find({ select: ["id", "title"] }));
const stored = materializedView("notes_m", { tables: [notes], grants: { reader: "read" } }, (q) => q.notes.find({ select: ["id", "title"] }));
const answer = fn("answer", { returns: t.integer(), language: "sql", grants: { reader: ["execute"] }, body: sql\`select 1\` });
export default schema({ tables: [notes], views: [listed, stored], functions: [answer] });`,
        database.url,
        { roles: true, config: `namespace: "${NAMESPACE}"` },
      );
      expect(outcome.kind, outcome.kind === "failed" ? outcome.detail : outcome.kind).toBe(
        "passed",
      );
      const rows = await sql.unsafe(`select
        has_table_privilege('okm_docs_reader', '${NAMESPACE}.notes_v', 'SELECT') as view,
        has_table_privilege('okm_docs_reader', '${NAMESPACE}.notes_m', 'SELECT') as matview,
        exists (
          select 1 from pg_proc p
          cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          join pg_roles r on r.oid = a.grantee
          where p.oid = '${NAMESPACE}.answer()'::regprocedure
            and r.rolname = 'okm_docs_reader' and a.privilege_type = 'EXECUTE'
        ) as routine`);
      expect([rows[0]?.view, rows[0]?.matview, rows[0]?.routine]).toEqual([true, true, true]);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  240_000,
);

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

async function flag(sql: Sql, text: string): Promise<boolean> {
  const rows = await sql.unsafe(text);
  return rows[0]?.ok === true;
}

async function dropRoles(names: readonly string[]): Promise<void> {
  const admin = openPostgres();
  try {
    for (const name of names) {
      await admin.unsafe(`drop owned by ${quote(name)}`).catch(() => undefined);
      await admin.unsafe(`drop role if exists ${quote(name)}`).catch(() => undefined);
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
}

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
