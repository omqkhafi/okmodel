/**
 * A foreign key violation under column tenancy names the constraint and says
 * the referenced row is not in this tenant.
 *
 * Real Postgres. The guard widens the key to `(org_id, tenant_id)`, so the body
 * used to list `tenant_id` as a failing field and gave `org_id` as its reason.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { TENANT_A, tenantApp } from "./archive-schema.js";

const gate = await loadPostgresGate();
const TASK_ID = "00000000-0000-4000-8000-0000000000aa";
const ORG_ID = "00000000-0000-4000-8000-0000000000bb";
const TENANT_B = "00000000-0000-4000-8000-0000000000b2";

async function failure(run: () => PromiseLike<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected a foreign key violation");
}

postgresTest(
  gate,
  "a tenant foreign key violation names the constraint, leaves tenant_id out and says the row is not in this tenant",
  async () => {
    await withPostgresSchema(async (sql, name) => {
      for (const statement of renderCatalog(tenantApp.catalog, name)) await sql.unsafe(statement);
      const db = connect(primaryUrl(), {
        schema: tenantApp,
        searchPath: name,
        max: 1,
      });
      try {
        await db.connected;
        const a = db.for({ tenantId: TENANT_A });
        // The org exists, for another tenant.
        await db.for({ tenantId: TENANT_B }).orgs.insert({ id: ORG_ID, name: "Other" });
        for (const orgId of [ORG_ID, "00000000-0000-4000-8000-0000000000cc"]) {
          const error = await failure(() => a.tasks.insert({ id: TASK_ID, title: "x", orgId }));
          expect(error.code).toBe("foreign_key");
          expect(error.fieldReason).toBe("tasks_org_id_tenant_id_fkey");
          expect(error.toHttp()).toEqual({
            status: 422,
            body: {
              code: "foreign_key",
              reason:
                "Foreign key violation on tasks.org_id (tasks_org_id_tenant_id_fkey): the referenced row is not in this tenant.",
              fields: { org_id: "tasks_org_id_tenant_id_fkey" },
            },
          });
          expect(Object.keys(error.fields())).not.toContain("tenant_id");
        }
        expect(await a.tasks.count()).toBe(0);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
