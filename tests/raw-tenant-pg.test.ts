/**
 * Every raw form on a tenant schema needs `trusted()` or `unscoped()`, and `hatches.trusted`
 * limits who may call `trusted()`.
 *
 * Real Postgres. A subquery in a class-raw fragment reads every tenant on column tenancy, so the
 * class form and `countOnly` are refused (OKM1702) like typed raw. Under `rlsTenancy` the database
 * still blocks the subquery for a role that does not bypass RLS. `hatches.trusted` refuses a caller
 * kind that is not listed (OKM1703) at `trusted()`, signed or not.
 */

import { expect } from "bun:test";

import { guarded } from "../src/contracts/calls.js";
import type { Call } from "../src/contracts/calls.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import "../src/dialects/pg/policy.js";
import {
  countOnly,
  fragment,
  ident,
  raw,
  schema,
  t,
  table,
  trusted,
} from "../src/dialects/pg/index.js";
import { connect, open } from "../src/runtime/pg/postgresjs.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { keyRows } from "../src/runtime/session/signed.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";

const gate = await loadPostgresGate();

const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";
const B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22";
const KEY = "raw-tenant-test-key-0123456789abcdef0123";
const PASSWORD = "rawtenant";

class Row {
  id = "";
  n = 0;
}

class Plain {
  id = "";
}

const PROBE = fragment`select ${ident("id")}, (select count(*) from notes) as n from notes`;
const OWN = fragment`select ${ident("id")} from notes`;
const WRITE = fragment`delete from notes where ${ident("id")} = ${"00000000-0000-4000-8000-000000000001"}`;

const kinds = sessionSettings(
  { kind: { name: "app.kind", type: "text" } },
  {
    hatches: {
      by: "kind",
      unscoped: ["system", "operator"],
      trusted: ["system", "operator"],
    },
  },
);

const columnApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  session: kinds,
  tables: [table("notes", { id: t.identity(), title: t.text() })],
});

const columnOpen = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [table("notes", { id: t.identity(), title: t.text() })],
});

const plainApp = schema({
  casing: "snake",
  tables: [table("notes", { id: t.identity(), title: t.text() })],
});

async function failure(run: () => Promise<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

function sync(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected the call to fail");
}

postgresTest(
  gate,
  "column tenancy: a subquery in class raw needs trusted(), and trusted() reaches the guard",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      for (const statement of renderCatalog(columnOpen.catalog, "public")) {
        await admin.unsafe(statement);
      }
      await admin.unsafe(
        `insert into notes (tenant_id, title) values ('${A}', 'a1'), ('${B}', 'b1'), ('${B}', 'b2')`,
      );
      const db = connect(database.url, { schema: columnOpen });
      await db.connected;
      const seen: Call[] = [];
      const flow = db.use(
        guarded((call) => {
          seen.push(call);
        }),
      );
      const scope = (): unknown => seen.at(-1)?.scope;
      const mine = flow.for({ tenantId: A });

      // The probe the rule closes: a subquery reads every tenant.
      const refused = await failure(() => raw(mine.notes, Row, "read", PROBE));
      expect(refused.code).toBe("OKM1702");
      expect(refused.fix.summary).toContain("trusted(client");
      expect(scope()).toEqual({ tenant: { tenantId: A } });
      const counted = await failure(() => raw(mine.notes, countOnly([]), "read", OWN));
      expect(counted.code).toBe("OKM1702");

      // With trusted() the call runs, keeps its outer wrap, and the guard sees the reason.
      const viaClient = await raw(trusted(mine, "report").notes, Row, "read", PROBE);
      expect(viaClient.map((row) => row.n)).toEqual([3]);
      expect(scope()).toEqual({ tenant: { tenantId: A }, trusted: "report" });
      const viaHandle = await raw(trusted(mine.notes, "handle report"), Row, "read", PROBE);
      expect(viaHandle).toHaveLength(1);
      expect(scope()).toEqual({
        tenant: { tenantId: A },
        trusted: "handle report",
      });
      expect(await raw(trusted(mine, "count").notes, countOnly([]), "read", OWN)).toEqual({
        length: 1,
      });
      expect(scope()).toEqual({ tenant: { tenantId: A }, trusted: "count" });
      expect(await raw(trusted(mine.notes, "count handle"), countOnly([]), "read", OWN)).toEqual({
        length: 1,
      });
      expect(scope()).toEqual({
        tenant: { tenantId: A },
        trusted: "count handle",
      });

      // unscoped() still runs class raw without trusted().
      const open = await raw(flow.unscoped("migration").notes, Row, "read", PROBE);
      expect(open).toHaveLength(3);
      expect(scope()).toEqual({ unscoped: "migration" });

      // A class-raw write on a tenant table stays refused, trusted or not.
      expect((await failure(() => raw(mine.notes, Plain, "write", WRITE))).code).toBe("OKM1702");
      const writeTrusted = await failure(() =>
        raw(trusted(mine, "cleanup").notes, Plain, "write", WRITE),
      );
      expect(writeTrusted.code).toBe("OKM1702");
      expect(writeTrusted.message).toContain("write");

      // Table methods are unaffected.
      expect(await mine.notes.count()).toBe(1);
      await db.close();
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "a schema without tenancy takes class raw and countOnly without trusted()",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      for (const statement of renderCatalog(plainApp.catalog, "public")) {
        await admin.unsafe(statement);
      }
      await admin.unsafe(`insert into notes (title) values ('x'), ('y')`);
      const db = connect(database.url, { schema: plainApp });
      await db.connected;
      const rows = await raw(db.notes, Row, "read", PROBE);
      expect(rows.map((row) => row.n)).toEqual([2, 2]);
      expect(await raw(db.notes, countOnly([]), "read", OWN)).toEqual({
        length: 2,
      });
      await db.close();
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "hatches.trusted: an unlisted kind, no kind, and the root client are refused at trusted()",
  async () => {
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      for (const statement of renderCatalog(columnApp.catalog, "public")) {
        await admin.unsafe(statement);
      }
      await admin.unsafe(
        `insert into notes (tenant_id, title) values ('${A}', 'a1'), ('${B}', 'b1')`,
      );
      const db = connect(database.url, { schema: columnApp, session: kinds });
      await db.connected;
      type Flow = { for(value: object): { notes: object } };
      const as = (kind: string): Flow =>
        (db as unknown as { with(value: object): Flow }).with({ kind });

      const user = as("user").for({ tenantId: A });
      const denied = sync(() => trusted(user, "report"));
      expect(denied.code).toBe("OKM1703");
      expect(denied.kind).toBe("forbidden");
      expect(denied.fieldReason).toBe("hatch");
      expect(denied.fields()).toEqual({ hatch: "trusted", kind: "user" });
      expect(denied.fix.summary).toContain("system, operator");
      // A handle is checked the same way, and nothing reached the database.
      expect(sync(() => trusted(user.notes, "report")).code).toBe("OKM1703");
      expect(await failure(() => raw(user.notes, Row, "read", PROBE))).toMatchObject({
        code: "OKM1702",
      });

      // No kind bound, and the root client.
      const unbound = (db as unknown as { for(value: object): object }).for({
        tenantId: A,
      });
      expect(sync(() => trusted(unbound, "report")).fields()).toEqual({
        hatch: "trusted",
        kind: "none",
      });
      expect(sync(() => trusted(db, "report")).code).toBe("OKM1703");

      // A listed kind runs, and the other hatch list is its own.
      const ops = as("operator").for({ tenantId: A });
      const rows = await raw(trusted(ops, "monthly report").notes, Row, "read", PROBE);
      expect(rows.map((row) => row.n)).toEqual([2]);
      expect(await raw(trusted(ops.notes, "monthly report"), countOnly([]), "read", OWN)).toEqual({
        length: 1,
      });

      await db.close();
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "rlsTenancy with a signed session: the database blocks the subquery, trusted() follows hatches.trusted",
  async () => {
    const signed = sessionSettings(
      { principal: { type: "text" }, kind: { type: "text" } },
      {
        signed: { keys: [KEY], maxAge: "30s" },
        hatches: {
          by: "kind",
          unscoped: ["system", "operator"],
          trusted: ["system", "operator"],
        },
      },
    );
    const rls = schema({
      casing: "snake",
      tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
      session: signed,
      tables: [table("notes", { id: t.identity(), title: t.text() })],
    });
    const database = await createIsolatedDatabase();
    const admin = openPostgres(database.url);
    try {
      const plan = planMigration({
        before: schema({ tables: [] }).catalog,
        after: rls.catalog,
        name: "init",
      });
      for (const step of plan.steps) await admin.unsafe(step.sql);
      for (const sql of sessionKeySql("public", keyRows([KEY]))) await admin.unsafe(sql);
      await admin.unsafe("drop role if exists raw_tenant_app");
      await admin.unsafe(
        `create role raw_tenant_app login password '${PASSWORD}' nosuperuser nobypassrls`,
      );
      await admin.unsafe("grant usage on schema public to raw_tenant_app");
      await admin.unsafe("grant select, insert, update, delete on notes to raw_tenant_app");
      await admin.unsafe(
        `insert into notes (tenant_id, title) values ('${A}', 'a1'), ('${B}', 'b1'), ('${B}', 'b2')`,
      );
      const url = new URL(database.url);
      url.username = "raw_tenant_app";
      url.password = PASSWORD;
      const db = connect(open({ url: url.toString(), max: 2 }), {
        schema: rls,
        session: signed,
      });
      type Flow = { for(value: object): { notes: object } };
      const as = (kind: string): Flow =>
        (db as unknown as { with(value: object): Flow }).with({
          principal: "p",
          kind,
        });

      const user = as("user").for({ tenantId: A });
      expect((await failure(() => raw(user.notes, Row, "read", PROBE))).code).toBe("OKM1702");
      expect(sync(() => trusted(user, "report")).code).toBe("OKM1703");
      expect(sync(() => trusted(user.notes, "report")).fields()).toEqual({
        hatch: "trusted",
        kind: "user",
      });

      const ops = as("operator").for({ tenantId: A });
      const rows = await raw(trusted(ops, "monthly").notes, Row, "read", PROBE);
      // The policy hides the other tenants from the subquery too.
      expect(rows.map((row) => row.n)).toEqual([1]);
      expect(await raw(trusted(ops, "monthly").notes, countOnly([]), "read", OWN)).toEqual({
        length: 1,
      });

      expect(sync(() => trusted(db, "root")).code).toBe("OKM1703");
      await (db as unknown as { close(): Promise<void> }).close();
    } finally {
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  300_000,
);
