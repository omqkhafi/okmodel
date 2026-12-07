/**
 * Refused writes leave the row count unchanged, including on a tenant table.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { or } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { LIST, TASK, TENANT_A, tenantApp } from "./archive-schema.js";

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "QA-C1: an undefined-only where changes no tenant row",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(tenantApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connect(primaryUrl(), { schema: tenantApp, searchPath: schemaName, max: 1 });
      try {
        await db.connected;
        const scoped = db.for({ tenantId: TENANT_A });
        await scoped.orgs.insert({ id: LIST, name: "Acme" });
        await scoped.tasks.insert({ id: TASK, title: "ship", orgId: LIST });
        const before = await scoped.orgs.count();
        const refused = await scoped.orgs
          .update({ where: { id: undefined } as never, set: { name: "gone" } })
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(OkmError);
        expect((refused as OkmError).code).toBe("OKM1129");
        const deleted = await scoped.tasks
          .delete({ where: { title: undefined } as never })
          .catch((error: unknown) => error);
        expect((deleted as OkmError).code).toBe("OKM1129");
        expect(await scoped.orgs.count()).toBe(before);
        expect(await scoped.tasks.count()).toBe(1);
        expect((await scoped.orgs.find({ where: { id: LIST }, limit: 1 }))[0]?.name).toBe("Acme");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "QA-H1: an empty or() branch changes no tenant row",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(tenantApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connect(primaryUrl(), { schema: tenantApp, searchPath: schemaName, max: 1 });
      try {
        await db.connected;
        const scoped = db.for({ tenantId: TENANT_A });
        await scoped.orgs.insert({ id: LIST, name: "Acme" });
        await scoped.tasks.insert({ id: TASK, title: "ship", orgId: LIST });
        const mixed = await scoped.tasks
          .delete({ where: or([{ id: TASK }, {}]) })
          .catch((error: unknown) => error);
        expect(mixed).toBeInstanceOf(OkmError);
        expect((mixed as OkmError).code).toBe("OKM1121");
        expect((mixed as OkmError).message).toContain("or() branch is empty");
        expect(await scoped.tasks.count()).toBe(1);
        expect(await scoped.orgs.count()).toBe(1);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "QA-H2: archive and restore with no predicate leave the parent and the child",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(tenantApp.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connect(primaryUrl(), { schema: tenantApp, searchPath: schemaName, max: 1 });
      try {
        await db.connected;
        const scoped = db.for({ tenantId: TENANT_A });
        await scoped.orgs.insert({ id: LIST, name: "Acme" });
        await scoped.tasks.insert({ id: TASK, title: "ship", orgId: LIST });
        const archived = await scoped.orgs
          .archive({ where: { name: undefined } as never })
          .catch((error: unknown) => error);
        expect((archived as OkmError).code).toBe("OKM1129");
        const restored = await scoped.orgs
          .restore({ where: { id: undefined } as never })
          .catch((error: unknown) => error);
        expect((restored as OkmError).code).toBe("OKM1129");
        expect(await scoped.orgs.find({ where: { id: LIST }, limit: 1 })).toHaveLength(1);
        expect(await scoped.tasks.find({ where: { id: TASK }, limit: 1 })).toHaveLength(1);
        expect(await scoped.orgs.onlyArchived().count()).toBe(0);
        expect(await scoped.tasks.onlyArchived().count()).toBe(0);
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
