/**
 * The tenancy `okm pull` reads from watch functions, on a compiled catalog: the bodies are the
 * ones migrate writes, so no database is needed. The closed loop is `pull-tenancy-watch-pg.test.ts`.
 */

import { expect, test } from "bun:test";

import { one, schema, t, table } from "../src/dialects/pg/index.js";
import { watch } from "../src/runtime/pg/watch.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { via } from "../src/runtime/tenancy/via.js";
import { recognizeTenancy } from "../src/tooling/migrate/pull-tenancy.js";

const organizations = table("organizations", { id: t.integer().primaryKey() }, { watch: watch() });
const users = table("users", { id: t.integer().primaryKey() });

test("a keyless table with two foreign key paths is not guessed, and the reason is reported", () => {
  const byUser = { user: one("users", "userId") };
  const sessions = table(
    "sessions",
    { id: t.integer().primaryKey(), userId: t.integer().references("users", { columns: ["id"] }) },
    { tenancy: via("user"), relations: byUser },
  );
  const notes = table(
    "notes",
    {
      id: t.integer().primaryKey(),
      organizationId: t.integer().references("organizations", { columns: ["id"] }),
      userId: t.integer().references("users", { columns: ["id"] }),
    },
    {
      tenancy: via("organization"),
      relations: { organization: one("organizations", "organizationId") },
    },
  );
  const app = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    tables: [organizations, users, sessions, notes],
  });
  expect(recognizeTenancy(app.catalog)).toEqual({
    reason:
      "notes has no tenant key and more than one foreign key path to one: organizationId; userId",
  });
});

test("a schema with tenancy and no watched table holds nothing to read", () => {
  const app = schema({
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    tables: [users],
  });
  expect(recognizeTenancy(app.catalog)).toBeUndefined();
});
