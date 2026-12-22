/**
 * Plan steps that depend on each other apply on PGlite in the order the planner writes them.
 */

import { expect, test } from "bun:test";

import { PGlite } from "@electric-sql/pglite";

import "../src/dialects/pg/policy.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { schema, sql, t, table } from "../src/dialects/pg/index.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const before = table("docs", {
  id: t.integer().primaryKey(),
  title: t.text(),
  body: t.text(),
  search: t.text().generated((c) => sql`upper(${c.title!})`),
});

const after = table("docs", {
  id: t.integer().primaryKey(),
  body: t.text(),
  search: t.text().generated((c) => sql`upper(${c.body!})`),
});

const session = (signed: boolean): Catalog =>
  schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    session: signed
      ? sessionSettings(
          { kind: { type: "text" } },
          {
            signed: { keys: ["k".repeat(40)], maxAge: "30s" },
            hatches: { by: "kind", unscoped: ["system"] },
          },
        )
      : sessionSettings(
          { kind: { type: "text", name: "app.kind" } },
          { hatches: { by: "kind", unscoped: ["system"] } },
        ),
    tables: [table("payments", { id: t.integer().primaryKey() })],
  }).catalog;

async function move(versions: readonly Catalog[]): Promise<PGlite> {
  const database = new PGlite();
  let previous = schema({ tables: [] }).catalog;
  for (const next of versions) {
    const plan = planMigration({ before: previous, after: next, name: "step", postgres: 17 });
    for (const step of plan.steps) await database.exec(step.sql);
    previous = next;
  }
  return database;
}

test("a generated expression is rewritten before the column it stops reading is dropped", async () => {
  const database = await move([
    schema({ tables: [before] }).catalog,
    schema({ tables: [after] }).catalog,
  ]);
  const columns = await database.query<{ column_name: string }>(
    "select column_name from information_schema.columns where table_name = 'docs' order by 1",
  );
  expect(columns.rows.map((row) => row.column_name)).toEqual(["body", "id", "search"]);
  await database.close();
});

test("policies are replaced before the signed getters and the key table are dropped", async () => {
  const database = await move([session(false), session(true), session(false)]);
  const left = await database.query<{ count: number }>(
    "select count(*)::int as count from pg_proc where proname like 'okm_ctx%'",
  );
  expect(left.rows[0]?.count).toBe(0);
  await database.close();
});
