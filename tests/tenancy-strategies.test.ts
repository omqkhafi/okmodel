/**
 * Composite and path tenancy: catalog shape, build refusals, and planned SQL.
 *
 * Rows on real Postgres are `tenancy-strategies-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { t, index, one, schema, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy, compositeTenancy, global, via } from "../src/runtime/tenancy/index.js";
import { archivable } from "../src/runtime/traits/index.js";
import {
  compositeApp,
  DOC,
  ORG_A,
  ORG,
  pathApp,
  PROJECT,
  TENANT_A,
  WS_1,
} from "./tenancy-strategies-schema.js";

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

test("composite keys widen the primary key, the unique, and the conflict target", async () => {
  const objects = compositeApp.catalog.objects;
  const pk = objects.find(
    (object) =>
      object.kind === "constraint" &&
      object.identity.parent.name === "documents" &&
      object.definition.constraintKind === "primaryKey",
  );
  expect(pk?.kind === "constraint" ? pk.definition.columns : []).toEqual([
    "id",
    "organization_id",
    "workspace_id",
  ]);
  const beside = objects.find(
    (object) =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "unique" &&
      object.identity.parent.name === "documents" &&
      object.definition.columns.join(",") === "id,organization_id,workspace_id",
  );
  expect(beside).toBeUndefined();
  const title = objects.find(
    (object) =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "unique" &&
      object.identity.parent.name === "documents" &&
      object.definition.columns.join(",") === "organization_id,workspace_id,title",
  );
  expect(title?.kind === "constraint" ? title.definition.columns : []).toEqual([
    "organization_id",
    "workspace_id",
    "title",
  ]);

  const db = connect(pool, { schema: compositeApp });
  const scoped = db.for({ organizationId: ORG_A, workspaceId: WS_1 });
  const planned = await scoped.documents
    .insert(
      { id: DOC, title: "shared", body: "a" },
      { onConflict: { on: "title", update: ["body"] } },
    )
    .sql();
  expect(planned.statements[0]?.text).toContain(
    'on conflict ("organization_id", "workspace_id", "title")',
  );
  const filtered = await scoped.documents.find({ limit: 1 }).sql();
  expect(filtered.text).toContain('"organization_id"');
  expect(filtered.text).toContain('"workspace_id"');
  expect(() => db.for({ organizationId: ORG_A } as never)).toThrow(OkmError);
  expect(() => db.for({ organizationId: ORG_A, workspaceId: WS_1, extra: "no" } as never)).toThrow(
    /extra/,
  );
});

test("an object map is refused in favor of the key list", () => {
  expect(() =>
    columnTenancy({
      key: { organizationId: "uuid", workspaceId: "uuid" },
      type: "uuid",
    } as never),
  ).toThrow(/field name/);
  expect(() =>
    compositeTenancy({
      key: { organizationId: "uuid", workspaceId: "uuid" },
      type: "uuid",
    } as never),
  ).toThrow(/list of field names/);
});

test("an index that does not lead with the first composite key is OKM1706", () => {
  expect(() =>
    schema({
      casing: "snake",
      tenancy: compositeTenancy({
        key: ["organizationId", "workspaceId"],
        type: "uuid",
        indexes: false,
      }),
      tables: [
        table(
          "documents",
          { id: t.id({ supplied: true }), title: t.text() },
          { indexes: (columns) => [index(columns.title)] },
        ),
      ],
    }),
  ).toThrow(/OKM1706|organization_id/);
});

test("a path ends at the tenant table and stores a unique on its declared key", async () => {
  const objects = pathApp.catalog.objects;
  const endpoint = objects.find(
    (object) =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "unique" &&
      object.identity.parent.name === "organizations" &&
      object.definition.columns.join(",") === "id",
  );
  expect(endpoint?.kind === "constraint" ? endpoint.identity.name : "").toBe(
    "organizations_id_key",
  );
  expect(endpoint?.kind === "constraint" ? endpoint.definition.columns : []).toEqual(["id"]);
  const projectFk = objects.find(
    (object) =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "foreignKey" &&
      object.identity.parent.name === "projects",
  );
  expect(projectFk?.kind === "constraint" ? projectFk.definition.columns : []).toEqual([
    "organization_id",
  ]);
  expect(projectFk?.kind === "constraint" ? projectFk.definition.references?.columns : []).toEqual([
    "id",
  ]);
  const projectIndex = objects.find(
    (object) => object.kind === "index" && object.identity.parent.name === "projects",
  );
  expect(projectIndex?.kind === "index" ? projectIndex.definition.columns[0] : "").toBe(
    "organization_id",
  );
  expect(
    objects.some(
      (object) =>
        object.kind === "column" &&
        object.identity.parent.name === "projects" &&
        object.identity.name === "tenant_id",
    ),
  ).toBe(false);

  const db = connect(pool, { schema: pathApp });
  const scoped = db.for({ tenantId: TENANT_A });
  const filtered = await scoped.projects.find({ limit: 1 }).sql();
  expect(filtered.text).toContain("exists (select 1 from");
  expect(filtered.text.includes("for share")).toBe(false);
  const inserted = await scoped.projects
    .insert({ id: PROJECT, name: "Road", organizationId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c01" })
    .sql();
  const insert = inserted.statements[0]?.text ?? "";
  expect(insert).toContain("exists (select 1 from");
  expect(insert).toContain("for share");
  const moved = await scoped.projects
    .update({ where: { id: PROJECT }, set: { organizationId: ORG } })
    .sql();
  const update = moved.statements[0]?.text ?? "";
  expect(update).toContain("with matched as");
  expect(update).toContain("(t.tableoid, t.ctid)");
  expect(update).toContain("for share");
  const renamed = await scoped.projects
    .update({ where: { id: PROJECT }, set: { name: "Road" } })
    .sql();
  expect(renamed.statements[0]?.text ?? "").not.toContain("with matched");
  const listed = await scoped.projects
    .update([{ where: { id: PROJECT }, set: { organizationId: ORG } }])
    .sql();
  const list = listed.statements[0]?.text ?? "";
  expect(list).toContain("rejected");
  expect(list).toContain("for share");
  let conflict: unknown;
  try {
    await scoped.projects.insert(
      { id: PROJECT, name: "Road", organizationId: ORG },
      { onConflict: { on: "name", return: true } },
    );
  } catch (error) {
    conflict = error;
  }
  expect(conflict).toBeInstanceOf(OkmError);
  expect(conflict instanceof OkmError ? conflict.code : "").toBe("OKM1120");
  const deep = await scoped.notes.find({ limit: 1 }).sql();
  const hops = deep.text;
  expect(hops).toContain("teams");
  expect(hops).toContain("departments");
  expect(hops).toContain("organizations");
});

test("a path that is too long, broken, cyclic, or short of a tenant table is OKM1705", () => {
  const tenancy = columnTenancy({ key: "tenantId", type: "uuid" });
  const organizations = table(
    "organizations",
    { id: t.id({ supplied: true }), name: t.text() },
    { indexes: (columns) => [index(...handles(columns, "tenantId"))] },
  );
  expect(() =>
    schema({
      tenancy,
      tables: [
        organizations,
        table(
          "notes",
          { id: t.id({ supplied: true }), organizationId: t.uuid().references("organizations") },
          { tenancy: via("a.b.c.d"), relations: { a: one("organizations", "organizationId") } },
        ),
      ],
    }),
  ).toThrow(/longer than 3/);

  expect(() =>
    schema({
      tenancy,
      tables: [
        organizations,
        table(
          "notes",
          { id: t.id({ supplied: true }), organizationId: t.uuid().references("organizations") },
          { tenancy: via("missing") },
        ),
      ],
    }),
  ).toThrow(/no to-one relation/);

  const countries = table(
    "countries",
    { id: t.id({ supplied: true }), name: t.text() },
    { tenancy: global("shared") },
  );
  expect(() =>
    schema({
      tenancy,
      tables: [
        countries,
        table(
          "notes",
          { id: t.id({ supplied: true }), countryId: t.uuid().references("countries") },
          { tenancy: via("country"), relations: { country: one("countries", "countryId") } },
        ),
      ],
    }),
  ).toThrow(/not a tenant table/);

  const left = table(
    "left",
    { id: t.id({ supplied: true }), rightId: t.uuid() },
    {
      tenancy: via("right.left"),
      relations: { right: one("right", "rightId") },
    },
  );
  const right = table(
    "right",
    { id: t.id({ supplied: true }), leftId: t.uuid() },
    {
      tenancy: via("left.right"),
      relations: { left: one("left", "leftId") },
    },
  );
  expect(() => schema({ tenancy, tables: [organizations, left, right] })).toThrow(/cycles/);
});

test("archivable on a path endpoint is OKM1705 when the schema is built", () => {
  const tenancy = columnTenancy({ key: "tenantId", type: "uuid" });
  const endpoint = table(
    "organizations",
    { id: t.id({ supplied: true }), name: t.text() },
    {
      traits: [archivable()],
      indexes: (columns) => [index(...handles(columns, "tenantId"))],
    },
  );
  const projects = table(
    "projects",
    {
      id: t.id({ supplied: true }),
      name: t.text(),
      organizationId: t.uuid().references("organizations"),
    },
    {
      tenancy: via("organization"),
      relations: { organization: one("organizations", "organizationId") },
    },
  );
  let error: unknown;
  try {
    schema({ casing: "snake", tenancy, tables: [endpoint, projects] });
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(OkmError);
  if (!(error instanceof OkmError)) return;
  expect(error.code).toBe("OKM1705");
  expect(error.message).toContain("organizations");
  expect(error.fix.summary).toContain("organizations");

  const shared = archivable();
  const plain = table(
    "organizations",
    { id: t.id({ supplied: true }), name: t.text() },
    { indexes: (columns) => [index(...handles(columns, "tenantId"))] },
  );
  let schemaLevel: unknown;
  try {
    schema({ casing: "snake", tenancy, traits: [shared], tables: [plain, projects] });
  } catch (caught) {
    schemaLevel = caught;
  }
  expect(schemaLevel).toBeInstanceOf(OkmError);
  expect(schemaLevel instanceof OkmError ? schemaLevel.message : "").toContain("organizations");

  const child = table(
    "projects",
    {
      id: t.id({ supplied: true }),
      name: t.text(),
      organizationId: t.uuid().references("organizations"),
    },
    {
      tenancy: via("organization"),
      relations: { organization: one("organizations", "organizationId") },
      traits: [archivable()],
    },
  );
  expect(() => schema({ casing: "snake", tenancy, tables: [plain, child] })).not.toThrow();
});

function handles(columns: object, ...fields: readonly string[]): { readonly name: string }[] {
  const record = columns as Readonly<Record<string, { readonly name: string }>>;
  return fields.map((field) => {
    const handle = record[field];
    if (handle === undefined) throw new Error(`missing ${field}`);
    return handle;
  });
}

test.each([
  ["columnTenancy", () => columnTenancy({ key: "tenantId", type: "uuid" })],
  [
    "compositeTenancy",
    () => compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" }),
  ],
])("%s: unscoped: false on a table that is not a tenant table is refused", (_, tenancy) => {
  const id = { id: t.integer().primaryKey() };
  const shared = () =>
    schema({
      tenancy: tenancy(),
      tables: [table("rates", id, { tenancy: global("shared"), unscoped: false })],
    });
  const path = () =>
    schema({
      tenancy: tenancy(),
      tables: [
        table("projects", id),
        table(
          "notes",
          { ...id, projectId: t.integer().references("projects") },
          {
            tenancy: via("project"),
            relations: { project: one("projects", "projectId") },
            unscoped: false,
          },
        ),
      ],
    });
  expect(shared).toThrow("Table rates sets unscoped: false, and the table is not a tenant table.");
  expect(path).toThrow("Table notes sets unscoped: false, and the table is not a tenant table.");
});
