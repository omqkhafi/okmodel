/**
 * OKM1550 flags a hand-written step that weakens rlsTenancy.
 *
 * Generated enable, force, and create steps stay clean. An allow needs a reason.
 */

import { tenantPolicyExpression } from "../src/contracts/catalog/policy.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import "../src/dialects/pg/policy.js";
import { t, schema, sql, table } from "../src/dialects/pg/index.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { readMigrationPlan } from "../src/tooling/migrate/files.js";
import { lintPlan, type Finding } from "../src/tooling/migrate/lint.js";
import { parsePlan, planMigration } from "../src/tooling/migrate/plan.js";

const notes = table("notes", { id: t.id({ supplied: true }), title: t.text() });
const other = table(
  "other",
  { id: t.id({ supplied: true }), title: t.text() },
  { tenancy: global("shared") },
);
const built = schema({
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes, other],
});
const empty = schema({ tables: [] }).catalog;

function hand(sql: string): readonly Finding[] {
  return lintPlan(parsePlan(`-- class: expand\n\n${sql}\n`), built.catalog, built.catalog);
}

function reasons(sql: string): readonly string[] {
  return hand(sql)
    .filter((item) => item.code === "OKM1550")
    .map((item) => item.reason);
}

test("generated rls steps are not OKM1550", () => {
  const plan = planMigration({ before: empty, after: built.catalog, name: "0001_init" });
  expect(lintPlan(plan, empty, built.catalog).some((item) => item.code === "OKM1550")).toBe(false);
});

test("OKM1550 flags every way to weaken row-level security", () => {
  expect(reasons("alter table notes disable row level security")).toEqual([
    "disables row level security",
  ]);
  expect(reasons("alter table notes no force row level security")).toEqual([
    "stops forcing row level security",
  ]);
  expect(reasons("drop policy notes_tenant on notes")).toEqual(["drops a policy"]);
  expect(reasons("drop policy if exists notes_tenant on notes")).toEqual(["drops a policy"]);
  expect(reasons("create policy extra on notes using (true)")).toEqual([
    "creates a policy that matches every row",
  ]);
  expect(reasons("create policy extra on notes using(true)")).toEqual([
    "creates a policy that matches every row",
  ]);
  expect(reasons("alter policy notes_tenant on notes using (true)")).toEqual([
    "widens a policy to match every row",
  ]);
  expect(reasons("alter policy notes_tenant on notes with check (true)")).toEqual([
    "widens a policy to match every row",
  ]);
  expect(reasons("alter role app with bypassrls")).toEqual(["grants BYPASSRLS"]);
  expect(reasons("create user app bypassrls")).toEqual(["grants BYPASSRLS"]);
  expect(reasons('alter table "public"."notes" owner to app')).toEqual([
    "changes the owner of a tenant table",
  ]);
  expect(reasons("create policy extra on notes using (1=1)")).toEqual([
    "creates a policy that is not the tenant predicate",
  ]);
  expect(reasons("create policy extra on notes as restrictive using (1=1)")).toEqual([]);
  expect(reasons("create policy extra on notes using ((true))")).toEqual([
    "creates a policy that is not the tenant predicate",
  ]);
  expect(reasons("create policy extra on notes using (true or false)")).toEqual([
    "creates a policy that is not the tenant predicate",
  ]);
  expect(reasons("alter policy notes_tenant on notes to public using (1=1)")).toEqual([
    "widens a policy away from the tenant predicate",
  ]);
  expect(
    reasons(
      "create policy extra on notes using (tenant_id = (nullif(current_setting('app.tenant'::text, true), ''::text))::uuid)",
    ),
  ).toEqual(["creates a policy that is not the tenant predicate"]);
  expect(reasons("create policy extra on other using (1=1)")).toEqual([]);
});

test("enable, force, and NOBYPASSRLS are not OKM1550", () => {
  expect(reasons("alter table notes enable row level security")).toEqual([]);
  expect(reasons("alter table notes force row level security")).toEqual([]);
  expect(reasons("alter role app nobypassrls")).toEqual([]);
  expect(reasons("alter role app with nobypassrls")).toEqual([]);
  expect(reasons("alter table other owner to app")).toEqual([]);
  expect(
    reasons(
      `create policy notes_tenant on notes using ${tenantPolicyExpression("tenant_id", "uuid")}`,
    ),
  ).toEqual([]);
});

test("OKM1550 sees LF, CRLF, and CR, and an allow needs a reason", () => {
  const sql = "alter table notes disable row level security;";
  for (const ending of ["\n", "\r\n", "\r"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "okm-rls-lint-"));
    const path = join(dir, "0002_hand.sql");
    writeFileSync(path, `-- class: expand${ending}${ending}${sql}${ending}`);
    try {
      const plan = readMigrationPlan(path);
      const found = lintPlan(plan, built.catalog, built.catalog).filter(
        (item) => item.code === "OKM1550",
      );
      expect(found.map((item) => item.reason)).toEqual(["disables row level security"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  expect(
    hand("-- okm-allow OKM1550: reviewed\nalter table notes disable row level security").some(
      (item) => item.code === "OKM1550",
    ),
  ).toBe(false);
  expect(
    hand("-- okm-allow OKM1550:\nalter table notes disable row level security").some(
      (item) => item.code === "OKM1510",
    ),
  ).toBe(true);
});

test("OKM1550 passes a drop policy only when a later step drops that table", () => {
  const drop = 'drop policy "open" on "public"."notes";';
  const codes = (text: string): readonly string[] => hand(text).map((item) => item.code);
  const then = (table: string): string =>
    `${drop}\n\n-- class: contract\n-- okm-allow OKM1511: the table is retired\ndrop table "public"."${table}";`;
  expect(codes(then("notes"))).not.toContain("OKM1550");
  expect(codes(then("other"))).toContain("OKM1550");
  expect(codes(drop)).toContain("OKM1550");
  // A file generated before this carries the allow, and it still matches its step.
  expect(codes(`-- okm-allow OKM1550: reviewed\n${then("notes")}`)).toEqual([]);
});

/** `notes` with one restrictive policy, and `other` with the tenant policies alone. */
function restricted(owner: "a" | "b") {
  return schema({
    casing: "snake",
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    tables: [
      table(
        "notes",
        { id: t.id({ supplied: true }), owner: t.text() },
        {
          policies: () => ({
            mine: {
              as: "restrictive",
              for: "select",
              to: "public",
              using: owner === "a" ? sql`owner = 'a'` : sql`owner = 'b'`,
            },
          }),
        },
      ),
      table("other", { id: t.id({ supplied: true }), owner: t.text() }),
    ],
  }).catalog;
}

/** `restricted("a")` where the stored `mine` is permissive, which a schema cannot declare. */
function permissive(): Catalog {
  const source = restricted("a");
  return {
    ...source,
    objects: source.objects.map((object) => {
      if (object.kind !== "policy" || object.identity.name !== "mine") return object;
      const { restrictive: _r, ...definition } = object.definition;
      return { ...object, definition };
    }),
  };
}

function against(before: Catalog, statements: string): readonly string[] {
  return lintPlan(parsePlan(`-- class: expand\n\n${statements}\n`), before, restricted("b"))
    .filter((item) => item.code === "OKM1550")
    .map((item) => item.reason);
}

const AWAY = "widens a policy away from the tenant predicate";

test("a planned change of a restrictive policy is an alter and not OKM1550", () => {
  const [before, after] = [restricted("a"), restricted("b")];
  const plan = planMigration({ before, after, name: "0002_owner" });
  expect(plan.steps.map((step) => step.sql)).toEqual([
    expect.stringContaining('alter policy "mine" on "public"."notes"'),
  ]);
  expect(lintPlan(plan, before, after).some((item) => item.code === "OKM1550")).toBe(false);
});

test("OKM1550 reads from the stored catalog whether an altered policy is restrictive", () => {
  const alter = "alter policy mine on notes using (owner = 'b')";
  expect(against(restricted("a"), alter)).toEqual([]);
  expect(against(permissive(), alter)).toEqual([AWAY]);
  // The schema after the plan has the policy. The stored catalog does not.
  expect(against(built.catalog, alter)).toEqual([AWAY]);
  // The same name on a table where the stored catalog has no such policy.
  expect(against(restricted("a"), "alter policy mine on other using (owner = 'b')")).toEqual([
    AWAY,
  ]);
});

test("OKM1550 still refuses the tenant policies and using (true) beside a restrictive policy", () => {
  const before = restricted("a");
  for (const name of ["notes_tenant", "notes_unscoped_select"]) {
    expect(against(before, `alter policy ${name} on notes using (owner = 'b')`)).toEqual([AWAY]);
  }
  expect(against(before, "alter policy mine on notes using (true)")).toEqual([
    "widens a policy to match every row",
  ]);
});

test("OKM1550 does not trust the stored kind once an earlier step gave the name away", () => {
  const alter = "alter policy mine on notes using (owner = 'b')";
  const allow = "-- class: expand\n-- okm-allow OKM1550: reviewed\n";
  const then = (first: string): string => `${first};\n\n-- class: expand\n${alter};`;
  expect(
    against(restricted("a"), then(`${allow}create policy mine on notes using (owner = 'c')`)),
  ).toContain(AWAY);
  expect(against(restricted("a"), then("alter policy open on notes rename to mine"))).toEqual([
    AWAY,
  ]);
  expect(against(restricted("a"), then("alter table old_notes rename to notes"))).toEqual([AWAY]);
  // Another policy on the table changes nothing about this one.
  expect(against(restricted("a"), then("alter policy open on notes rename to shut"))).toEqual([]);
});
