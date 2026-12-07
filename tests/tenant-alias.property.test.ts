/**
 * QA-S4: every tenant-table alias in compiled SQL carries the tenant predicate.
 *
 * Random where, include, aggregate, page, and batch shapes. A global table has
 * no alias to check. An insert names the tenant column instead of a where.
 */

import { expect, test } from "bun:test";
import fc from "fast-check";

import type { DriverPool } from "../src/contracts/driver.js";
import {
  bytea,
  date,
  eq,
  has,
  id,
  jsonb,
  not,
  or,
  schema,
  table,
  timestamptz,
  uuid,
} from "../src/dialects/pg/index.js";
import { tag } from "../src/dialects/pg/operators.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { effectivePredicate, refuseUndefined } from "../src/runtime/predicate.js";
import { assertGate } from "./gate-property.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { app, ORG, TASK, TENANT_A } from "./tenancy-schema.js";

const INSTANT = Temporal.Instant.from("2020-01-02T03:04:05Z");
const PLAIN = Temporal.PlainDate.from("2020-02-29");
const BYTES = new Uint8Array([1, 2, 3, 4]);

const valued = table("valued", {
  id: id({ default: "none" }),
  createdAt: timestamptz(),
  day: date(),
  blob: bytea(),
  meta: jsonb(),
  orgId: uuid(),
});

const valuedApp = schema({
  defaults: { time: "temporal" },
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [valued],
});

const objectWhere = fc.oneof(
  fc.constant({ createdAt: eq(INSTANT) }),
  fc.constant({ day: eq(PLAIN) }),
  fc.constant({ blob: eq(BYTES) }),
  fc.constant({ meta: eq({}) }),
  fc.constant({ meta: eq({ a: 1 }) }),
);

const TENANT = new Set(["orgs", "tasks"]);

const pool = {
  capabilities: {
    transactions: "interactive",
    stream: false,
    listen: false,
    cancel: false,
  },
  execute: () => Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] }),
  batch: () => Promise.resolve([]),
  stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
  close: () => Promise.resolve(),
} as DriverPool;

const where = fc.oneof(
  fc.constant(undefined),
  fc.constant({}),
  fc.constant({ title: undefined }),
  fc.constant({ title: "ship" }),
  fc.constant({ id: TASK, title: undefined }),
  fc.constant(or([{ title: "ship" }, { code: "a" }])),
  fc.constant({ title: eq("ship") }),
  fc.constant({ title: not("secret") }),
  fc.constant(tag("and", [{ title: "ship" }, { code: undefined }])),
  fc.constant({ org: has({ name: "Acme" }) }),
);

const kind = fc.constantFrom(
  "find",
  "include",
  "nested",
  "aggregate",
  "page",
  "batch",
) as fc.Arbitrary<"find" | "include" | "nested" | "aggregate" | "page" | "batch">;

/** A write needs a predicate and refuses `undefined` (OKM1129), so a filter that fails either is replaced. */
function writeWhere(filter: unknown): unknown {
  if (!effectivePredicate(filter)) return { id: TASK };
  try {
    refuseUndefined("tasks", filter, "update");
  } catch {
    return { id: TASK };
  }
  return filter;
}

function textsOf(value: unknown): string[] {
  if (value !== null && typeof value === "object" && "text" in value) {
    return [String((value as { text: unknown }).text)];
  }
  if (value !== null && typeof value === "object" && "statements" in value) {
    const statements = (value as { statements: readonly { text: string }[] }).statements;
    return statements.map((statement) => statement.text);
  }
  return [];
}

function aliases(sql: string): readonly { readonly table: string; readonly alias: string }[] {
  const found: { table: string; alias: string }[] = [];
  const pattern =
    /(?:from|join|update|delete from)\s+"([^"]+)"(?:\s+as)?\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
  for (const match of sql.matchAll(pattern)) {
    const table = match[1];
    const alias = match[2];
    if (table !== undefined && alias !== undefined) found.push({ table, alias });
  }
  return found;
}

function tenantOnEveryAlias(sql: string): void {
  if (sql.startsWith("insert into")) {
    const table = /insert into "([^"]+)"/.exec(sql)?.[1];
    if (table !== undefined && TENANT.has(table)) expect(sql).toContain('"tenant_id"');
    return;
  }
  for (const { table, alias } of aliases(sql)) {
    if (!TENANT.has(table)) continue;
    expect(sql).toContain(`${alias}."tenant_id"`);
  }
}

test("QA-S4: tenant SQL keeps the predicate on every table alias", async () => {
  const db = connect(pool, { schema: app });
  await db.connected;
  const scoped = db.for({ tenantId: TENANT_A });
  await assertGate(
    "QA-S4",
    fc.asyncProperty(kind, where, async (op, filter) => {
      const clause = filter === undefined ? {} : { where: filter as never };
      const pending =
        op === "find"
          ? scoped.tasks.find({ ...clause, limit: 2 } as never).sql()
          : op === "include"
            ? scoped.tasks.find({ ...clause, limit: 1, include: { org: true } } as never).sql()
            : op === "nested"
              ? scoped.orgs
                  .find({ limit: 1, include: { tasks: { limit: 2, ...clause } } } as never)
                  .sql()
              : op === "aggregate"
                ? scoped.tasks.aggregate({ count: true, ...clause } as never).sql()
                : op === "page"
                  ? scoped.tasks
                      .page({ limit: 2, orderBy: { title: "asc" }, ...clause } as never)
                      .sql()
                  : Promise.all([
                      scoped.tasks.insert({ id: TASK, title: "ship", code: "a", orgId: ORG }).sql(),
                      scoped.tasks
                        .update({
                          where: writeWhere(filter) as never,
                          set: { title: "next" },
                        })
                        .sql(),
                      scoped.tasks
                        .delete({
                          where: writeWhere(filter) as never,
                        })
                        .sql(),
                    ]);
      const value = await pending;
      const texts = Array.isArray(value) ? value.flatMap(textsOf) : textsOf(value);
      expect(texts.length).toBeGreaterThan(0);
      for (const text of texts) tenantOnEveryAlias(text);
    }),
    24,
  );
});

test("QA-S4: object-valued equality keeps the predicate", async () => {
  const db = connect(pool, { schema: valuedApp });
  await db.connected;
  const scoped = db.for({ tenantId: TENANT_A });
  await assertGate(
    "QA-S4-objects",
    fc.asyncProperty(objectWhere, async (filter) => {
      const compiled = await scoped.valued.find({ where: filter, limit: 2 }).sql();
      const text = "text" in compiled ? compiled.text : "";
      expect(text).toContain('t."tenant_id"');
      expect(text).toContain(" = ");
      expect(text).toContain("$");
    }),
    12,
  );
});
