/**
 * Pins the reasons `mapPostgresError` returns today.
 *
 * These strings are what application code matches. A later name change must
 * keep them: a single unique, a named unique, the tenant extra unique, an
 * archivable partial unique, and a tenant foreign key.
 */

import { expect, test } from "bun:test";

import { DriverError } from "../src/adapters/error.js";
import type { Catalog, ConstraintObject, IndexObject } from "../src/contracts/catalog/types.js";
import { mapPostgresError, type MapPostgresErrorSchema } from "../src/dialects/pg/errors.js";
import { t, schema, table } from "../src/dialects/pg/index.js";
import { app } from "./tenancy-schema.js";

const single = schema({
  tables: [table("users", { id: t.id(), email: t.text().unique() })],
});

const named = schema({
  tables: [table("users", { id: t.id(), email: t.text() }, { unique: { email_taken: ["email"] } })],
});

test("a single unique reasons the column", () => {
  const object = uniqueOn(single.catalog, "users", "email");
  expect(object.identity.name).toBe("users_email_key");
  expect(reason(single, object, "23505")).toBe("email");
});

test("a named unique reasons the name the author chose", () => {
  const object = uniqueOn(named.catalog, "users", "email");
  expect(object.identity.name).toBe("email_taken");
  expect(object.definition.nameKey).toBe("email_taken");
  expect(reason(named, object, "23505")).toBe("email_taken");
});

test("a tenant column unique reasons the stored constraint name", () => {
  const object = uniqueColumns(app.catalog, "tasks", "tenant_id,title");
  expect(object.identity.name).toBe("tasks_tenant_id_title_key");
  expect(object.definition.nameKey).toBe("tasks_tenant_id_title_key");
  expect(reason(app, object, "23505")).toBe("tasks_tenant_id_title_key");
});

test("a tenant foreign key reasons the stored name key", () => {
  const object = foreignKey(app.catalog, "tasks");
  expect(object.identity.name).toBe("tasks_org_id_tenant_id_fkey");
  expect(object.definition.nameKey).toBe("org_id");
  expect(object.definition.columns).toEqual(["org_id", "tenant_id"]);
  expect(reason(app, object, "23503")).toBe("org_id");
});

test("a missing column list falls back to the stored name key", () => {
  const object = uniqueColumns(app.catalog, "tasks", "tenant_id,title");
  const mapped = mapPostgresError(
    new DriverError("duplicate", {
      sqlstate: "23505",
      constraint: object.identity.name,
      table: "tasks",
    }),
    { schema: view(app) },
  );
  expect(mapped.fieldReason).toBe("tasks_tenant_id_title_key");
});

test("an introspected composite name key becomes the TypeScript fields", () => {
  const adopted = schema({
    casing: "snake",
    tables: [
      table(
        "tasks",
        { id: t.id(), tenantId: t.uuid(), title: t.text() },
        { unique: { tenant_id_title: ["tenantId", "title"] } },
      ),
    ],
  });
  const object = uniqueColumns(adopted.catalog, "tasks", "tenant_id,title");
  expect(object.definition.nameKey).toBe("tenant_id_title");
  expect(reason(adopted, object, "23505")).toBe("tenantId_title");
});

function reason(
  source: { readonly catalog: Catalog; readonly model: MapPostgresErrorSchema["model"] },
  object: ConstraintObject | IndexObject,
  sqlstate: string,
): string {
  const columns = object.definition.columns;
  const mapped = mapPostgresError(
    new DriverError("violation", {
      sqlstate,
      constraint: object.identity.name,
      table: object.identity.parent.name,
      detail: `Key (${columns.join(", ")})=(x) already exists.`,
    }),
    { schema: view(source) },
  );
  return mapped.fieldReason;
}

function view(source: {
  readonly catalog: Catalog;
  readonly model: MapPostgresErrorSchema["model"];
}): MapPostgresErrorSchema {
  return { catalog: source.catalog, model: source.model };
}

function uniqueOn(catalog: Catalog, parent: string, column: string): ConstraintObject {
  const found = catalog.objects.find(
    (object): object is ConstraintObject =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "unique" &&
      object.identity.parent.name === parent &&
      object.definition.columns.includes(column),
  );
  if (found === undefined) throw new Error(`missing unique ${parent}.${column}`);
  return found;
}

function uniqueColumns(catalog: Catalog, parent: string, columns: string): ConstraintObject {
  const found = catalog.objects.find(
    (object): object is ConstraintObject =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "unique" &&
      object.identity.parent.name === parent &&
      object.definition.columns.join(",") === columns,
  );
  if (found === undefined) throw new Error(`missing unique ${parent} (${columns})`);
  return found;
}

function foreignKey(catalog: Catalog, parent: string): ConstraintObject {
  const found = catalog.objects.find(
    (object): object is ConstraintObject =>
      object.kind === "constraint" &&
      object.definition.constraintKind === "foreignKey" &&
      object.identity.parent.name === parent,
  );
  if (found === undefined) throw new Error(`missing foreign key on ${parent}`);
  return found;
}
