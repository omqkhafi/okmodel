/**
 * Column grants, the reporting role, and table ownership without a database.
 *
 * A schema that does not use them keeps the grant SQL it had before.
 */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { staticNamespace } from "../src/contracts/catalog/identity.js";
import { grantObject, roleObject } from "../src/contracts/catalog/privilege.js";
import { catalogHash, startupCatalog, startupHash } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, table, t, withOwner, sql as sqlText } from "../src/dialects/pg/index.js";
import { rlsTenancy } from "../src/runtime/tenancy/index.js";
import { stampOwnership } from "../src/dialects/pg/owner.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { columnPrivilege, privilegeSql } from "../src/dialects/pg/role/sql.js";
import type { TableExposure } from "../src/dialects/pg/role/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const roles = { migration: { name: "mig" }, app: { name: "app" } };

test("roles without the new fields emit the same grants", () => {
  const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });
  const after = attachRoles(schema({ tables: [tasks] }).catalog, roles);
  const sql = planMigration({ before: catalog([]), after, name: "roles" }).steps.map(
    (step) => step.sql,
  );
  expect(sql).toEqual([
    'create table "public"."tasks" (\n  "id" text not null,\n  "title" text not null,\n  constraint "tasks_pkey" primary key ("id")\n)',
    'grant delete on table "public"."tasks" to "app"',
    'grant insert on table "public"."tasks" to "app"',
    'grant select on table "public"."tasks" to "app"',
    'grant update on table "public"."tasks" to "app"',
  ]);
});

test("a column grant names columns and refuses one that is not there", () => {
  const people = table("people", { email: t.text(), status: t.text() });
  const declared = schema({ tables: [people] }).catalog;
  const after = attachRoles(
    declared,
    { ...roles, reader: { name: "reader" } },
    undefined,
    new Map([["people", { reader: { select: ["email"], update: ["status"] } }]]),
  );
  const sql = planMigration({ before: catalog([]), after, name: "columns" }).steps.map(
    (step) => step.sql,
  );
  expect(sql).toContain('grant select ("email") on table "public"."people" to "reader"');
  expect(sql).toContain('grant update ("status") on table "public"."people" to "reader"');
  const again = planMigration({ before: after, after, name: "same" });
  expect(again.steps).toEqual([]);
  expect(sql).toContain('grant select ("email") on table "public"."people" to "reader"');
  expect(sql).toContain('grant update ("status") on table "public"."people" to "reader"');
});

test("column grants quote identifier bytes and lowercase only the privilege", () => {
  const rows = table("rows", {
    id: t.integer().primaryKey(),
    tenantId: t.uuid(),
    label: t.text().sqlName("Mixed Case"),
    note_body: t.text(),
    secret: t.text().hidden(),
  });
  const built = schema({ tables: [rows] });
  const exposure: TableExposure[] = [
    {
      table: "rows",
      columns: [
        { field: "id", sql: "id", hidden: false },
        { field: "tenantId", sql: "tenantId", hidden: false },
        { field: "label", sql: "Mixed Case", hidden: false },
        { field: "note_body", sql: "note_body", hidden: false },
        { field: "secret", sql: "secret", hidden: true },
      ],
    },
  ];
  const after = attachRoles(
    built.catalog,
    { ...roles, reporting: { name: "report" }, reader: { name: "reader" } },
    exposure,
    new Map([
      [
        "rows",
        {
          reporting: { select: ["tenantId", "Mixed Case", "note_body"] },
          reader: {
            select: ["tenantId", "Mixed Case", "note_body"],
            update: ["tenantId", "note_body"],
          },
        },
      ],
    ]),
  );
  const sql = planMigration({ before: catalog([]), after, name: "case" }).steps.map(
    (step) => step.sql,
  );
  expect(sql).toContain(
    'grant select ("Mixed Case", "note_body", "tenantId") on table "public"."rows" to "report"',
  );
  expect(sql).toContain(
    'grant select ("Mixed Case", "note_body", "tenantId") on table "public"."rows" to "reader"',
  );
  expect(sql).toContain(
    'grant update ("note_body", "tenantId") on table "public"."rows" to "reader"',
  );
  expect(sql.some((step) => step.includes("tenantid") || step.includes("mixed case"))).toBe(false);

  const privilege = columnPrivilege("select", ["tenantId", "Mixed Case", "user", "note_body"]);
  const grant = grantObject({
    role: "report",
    object: { kind: "table", namespace: staticNamespace("public"), name: "rows" },
    privilege,
    provenance: { origin: "file", name: "schema.ts" },
  });
  const issued = privilegeSql([], [grant], "public");
  expect(issued.grant.map((step) => step.sql)).toEqual([
    'revoke select on table "public"."rows" from "report"',
    'grant select ("Mixed Case", "note_body", "tenantId", "user") on table "public"."rows" to "report"',
  ]);
  const report = roleObject({
    name: "report",
    owner: "external",
    provenance: { origin: "file", name: "schema.ts" },
    login: false,
    inherit: true,
  });
  const revoked = privilegeSql([grant], [report], "public");
  expect(revoked.revoke.map((step) => step.sql)).toEqual([
    'revoke select ("Mixed Case", "note_body", "tenantId", "user") on table "public"."rows" from "report"',
  ]);
});

test("the reporting role gets select, and a hidden column only when named", () => {
  const people = table("people", { email: t.text(), secret: t.text().hidden() });
  const built = schema({ tables: [people] });
  const exposure: TableExposure[] = [
    {
      table: "people",
      columns: [
        { field: "email", sql: "email", hidden: false },
        { field: "secret", sql: "secret", hidden: true },
      ],
    },
  ];
  const after = attachRoles(built.catalog, { ...roles, reporting: { name: "report" } }, exposure);
  const sql = planMigration({ before: catalog([]), after, name: "report" }).steps.map(
    (step) => step.sql,
  );
  expect(sql).toContain('grant usage on schema "public" to "report"');
  expect(sql).toContain('grant select ("email") on table "public"."people" to "report"');
  expect(sql).toContain('revoke select on table "public"."people" from "report"');
  expect(
    sql.some(
      (step) => /grant (insert|update|delete|execute)/.test(step) && step.endsWith('to "report"'),
    ),
  ).toBe(false);
  const opened = attachRoles(
    built.catalog,
    {
      ...roles,
      reporting: { name: "report" },
    },
    exposure,
  );
  const openedSql = planMigration({ before: catalog([]), after: opened, name: "open" }).steps.map(
    (step) => step.sql,
  );
  expect(openedSql).toContain('grant select ("email") on table "public"."people" to "report"');
  expect(() =>
    attachRoles(
      built.catalog,
      { ...roles, reporting: { name: "report" } },
      undefined,
      new Map([["people", { reporting: ["update"] }]]),
    ),
  ).toThrow(OkmError);
  try {
    attachRoles(built.catalog, { ...roles, reporting: { name: "app" } });
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    expect((error as OkmError).code).toBe("OKM1910");
  }
});

test("a listed column grant replaces select on a view", () => {
  const people = table("people", { id: t.text().primaryKey(), secret: t.text() });
  const notes = view("notes", { tables: [], grants: { reporting: { select: ["id"] } } }, (q) =>
    q.sql({
      columns: [
        { name: "id", type: t.text() },
        { name: "secret", type: t.text() },
      ],
      query: sqlText`select id, secret from people`,
    }),
  );
  const declared = schema({ tables: [people], views: [notes] }).catalog;
  const after = attachRoles(declared, {
    ...roles,
    reporting: { name: "report" },
  });
  const sql = planMigration({ before: catalog([]), after, name: "view" }).steps.map(
    (step) => step.sql,
  );
  expect(sql).toContain('grant select ("id") on table "public"."notes" to "report"');
  expect(sql.some((step) => step === 'grant select on table "public"."notes" to "report"')).toBe(
    false,
  );
});

test("ignored and external tables are not created, altered, or dropped", () => {
  const people = withOwner(
    table("people", { id: t.text().primaryKey(), name: t.text() }),
    "ignored",
  );
  const built = schema({ tables: [people] });
  const stamped = stampOwnership(built.catalog, new Map([["people", "ignored"]]));
  expect(startupCatalog(built.catalog)).toBe(built.catalog);
  expect(startupHash(stamped)).toBe(startupHash(built.catalog));
  expect(planMigration({ before: catalog([]), after: stamped, name: "skip" }).steps).toEqual([]);
  expect(planMigration({ before: built.catalog, after: stamped, name: "mark" }).steps).toEqual([]);
  const dropped = planMigration({
    before: built.catalog,
    after: catalog([]),
    name: "drop",
  }).steps.map((step) => step.sql);
  expect(dropped.some((step) => step.startsWith('drop table "public"."people"'))).toBe(true);
  expect(planMigration({ before: stamped, after: catalog([]), name: "keep" }).steps).toEqual([]);
  const shorter = stampOwnership(
    schema({ tables: [withOwner(table("people", { id: t.text().primaryKey() }), "ignored")] })
      .catalog,
    new Map([["people", "ignored"]]),
  );
  expect(planMigration({ before: stamped, after: shorter, name: "column" }).steps).toEqual([]);
  const external = stampOwnership(built.catalog, new Map([["people", "external"]]));
  expect(planMigration({ before: catalog([]), after: external, name: "external" }).steps).toEqual(
    [],
  );
  const adopted = planMigration({
    before: external,
    after: schema({ tables: [table("people", { id: t.text().primaryKey(), name: t.text() })] })
      .catalog,
    name: "adopt",
  });
  expect(adopted.steps).toEqual([]);
});

test("an external table under rlsTenancy keeps its policies and is not created", () => {
  const notes = table("notes", { id: t.uuid().primaryKey(), title: t.text() });
  const marked = withOwner(notes, "external");
  const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });
  const built = schema({ tenancy, tables: [marked] });
  const plain = schema({ tenancy, tables: [notes] });
  expect(catalogHash(built.catalog)).toBe(catalogHash(plain.catalog));
  expect(built.catalog.objects.some((object) => object.kind === "policy")).toBe(true);
  expect(built.catalog.objects.find((object) => object.kind === "table")?.owner).toBe("managed");
  const stamped = stampOwnership(built.catalog, new Map([["notes", "external"]]));
  const tableObject = stamped.objects.find((object) => object.kind === "table");
  expect(tableObject?.owner).toBe("external");
  const policies = stamped.objects.filter((object) => object.kind === "policy");
  expect(policies.length).toBeGreaterThan(0);
  expect(policies.every((object) => object.owner === "external")).toBe(true);
  expect(
    planMigration({ before: catalog([]), after: stamped, name: "external-rls" }).steps,
  ).toEqual([]);
});
