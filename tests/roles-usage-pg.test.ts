/**
 * Namespace USAGE with object grants, signed-context getters for a role a policy names, `memberOf` by
 * roles key, and membership options kept in sync by `okm roles apply`.
 *
 * NEON_* and SUPABASE_* are ignored. The topology URL is the local primary.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import "../src/dialects/pg/policy.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { assertRoleHealth } from "../src/dialects/pg/role/check.js";
import { attachRoles, type RolesInput } from "../src/dialects/pg/role/index.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { createSigner, keyRows } from "../src/runtime/session/signed.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { global, rlsTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { applyTarget } from "../src/tooling/migrate/apply.js";
import { assertAuthorDrift } from "../src/tooling/migrate/drift.js";
import type { MigrateConfig } from "../src/tooling/migrate/config.js";
import { placeCatalog } from "../src/dialects/pg/place-catalog.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { sessionKeySql } from "../src/tooling/migrate/session-keys.js";
import { applyRoles, roleStatus } from "../src/tooling/migrate/roles-cmd.js";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("NEON_") || key.startsWith("SUPABASE_")) delete process.env[key];
}

const gate = await loadPostgresGate();

const NAMESPACE = "oke";
const KEY = "roles-usage-test-key-0123456789abcdef";
const A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function names(): { migration: string; app: string; console: string } {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return {
    migration: `ru_mig_${suffix}`,
    app: `ru_app_${suffix}`,
    console: `ru_con_${suffix}`,
  };
}

function rolesFor(n: ReturnType<typeof names>): RolesInput {
  return {
    migration: { name: n.migration },
    app: { name: n.app },
    console: { name: n.console },
  };
}

async function can(sql: Sql, role: string, statement: string): Promise<boolean> {
  await sql.unsafe(`set role ${quote(role)}`);
  try {
    await sql.unsafe(statement);
    return true;
  } catch {
    return false;
  } finally {
    await sql.unsafe("reset role");
  }
}

async function createRoles(sql: Sql, list: readonly string[]): Promise<void> {
  for (const name of list) await sql.unsafe(`create role ${quote(name)}`);
}

/** Roles are cluster-wide, so they are dropped from the primary after the test database is gone. */
async function dropRoles(n: ReturnType<typeof names>): Promise<void> {
  const sql = openPostgres();
  try {
    for (const name of [n.console, n.app, n.migration]) {
      await sql.unsafe(`drop role if exists ${quote(name)}`);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function declare(n: ReturnType<typeof names>): Catalog {
  const built = schema({
    tables: [table("ops", { id: t.integer().primaryKey() })],
  });
  return attachRoles(
    placeCatalog(built.catalog, NAMESPACE, new Map(), []),
    rolesFor(n),
    undefined,
    new Map([["ops", { console: ["select"] }]]),
    undefined,
    NAMESPACE,
  );
}

postgresTest(
  gate,
  "a custom role with a table grant in a non-public namespace can select; drift on its USAGE is OKM1520",
  async () => {
    const n = names();
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await createRoles(sql, [n.migration, n.app, n.console]);
      await sql.unsafe(`create schema ${quote(NAMESPACE)} authorization ${quote(n.migration)}`);
      await sql.unsafe(`grant usage on schema ${quote(NAMESPACE)} to ${quote(n.app)}`);
      const declared = declare(n);
      const steps = planMigration({
        before: catalog([]),
        after: declared,
        name: "init",
        schema: NAMESPACE,
      }).steps;
      expect(steps.map((step) => step.sql)).toContain(
        `grant usage on schema ${quote(NAMESPACE)} to ${quote(n.console)}`,
      );
      await applyTarget({
        url: database.url,
        target: "default",
        protected: false,
        migrationRole: n.migration,
        schema: NAMESPACE,
        migrations: [{ id: "0001_init", catalogHash: "init", steps }],
      });
      expect(await can(sql, n.console, `select * from ${quote(NAMESPACE)}.ops`)).toBe(true);
      expect(await can(sql, n.console, `insert into ${quote(NAMESPACE)}.ops values (1)`)).toBe(
        false,
      );
      const roles = rolesFor(n);
      await assertAuthorDrift(database.url, declared, roles);
      await sql.unsafe(`revoke usage on schema ${quote(NAMESPACE)} from ${quote(n.console)}`);
      let revoked: unknown;
      try {
        await assertAuthorDrift(database.url, declared, roles);
      } catch (error) {
        revoked = error;
      }
      expect((revoked as OkmError).code).toBe("OKM1520");
      expect((revoked as OkmError).message).toContain("usage on schema");
      expect(await can(sql, n.console, `select * from ${quote(NAMESPACE)}.ops`)).toBe(false);
      await sql.unsafe(`grant usage on schema ${quote(NAMESPACE)} to ${quote(n.console)}`);
      await assertAuthorDrift(database.url, declared, roles);
      // A stray grant to the app role on the table is drift too.
      await sql.unsafe(`grant select on ${quote(NAMESPACE)}.ops to ${quote(n.app)}`);
      let stray: unknown;
      try {
        await assertAuthorDrift(database.url, declared, roles);
      } catch (error) {
        stray = error;
      }
      expect((stray as OkmError).code).toBe("OKM1520");
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles(n);
    }
  },
  120_000,
);

postgresTest(
  gate,
  "Ask 6: grants { app: [], console: [select] } gives the app role nothing, and a hand revoke shows OKM1520",
  async () => {
    const n = names();
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await createRoles(sql, [n.migration, n.app, n.console]);
      await sql.unsafe(`create schema ${quote(NAMESPACE)} authorization ${quote(n.migration)}`);
      await sql.unsafe(`grant usage on schema ${quote(NAMESPACE)} to ${quote(n.app)}`);
      const built = schema({
        tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
        tables: [
          table(
            "audit",
            { id: t.integer().primaryKey() },
            {
              tenancy: global("engine log"),
              grants: { app: [], console: ["select"] },
            },
          ),
        ],
      });
      const roles = rolesFor(n);
      const declared = attachRoles(
        placeCatalog(built.catalog, NAMESPACE, new Map(), []),
        roles,
        undefined,
        new Map([["audit", { app: [], console: ["select"] }]]),
        undefined,
        NAMESPACE,
      );
      const steps = planMigration({
        before: catalog([]),
        after: declared,
        name: "init",
        schema: NAMESPACE,
      }).steps.map((step) => step.sql);
      const granted = steps.filter((sql) => /^grant /i.test(sql) && sql.includes("audit"));
      expect(granted).toHaveLength(1);
      expect(granted[0]).toContain(quote(n.console));
      expect(steps.some((sql) => sql.includes(`to ${quote(n.app)}`) && sql.includes("audit"))).toBe(
        false,
      );
      await applyTarget({
        url: database.url,
        target: "default",
        protected: false,
        migrationRole: n.migration,
        schema: NAMESPACE,
        migrations: [
          {
            id: "0001_init",
            catalogHash: "init",
            steps: planMigration({
              before: catalog([]),
              after: declared,
              name: "init",
              schema: NAMESPACE,
            }).steps,
          },
        ],
      });
      expect(await can(sql, n.console, `select * from ${quote(NAMESPACE)}.audit`)).toBe(true);
      expect(await can(sql, n.app, `select * from ${quote(NAMESPACE)}.audit`)).toBe(false);
      await assertAuthorDrift(database.url, declared, roles);
      await sql.unsafe(`revoke select on ${quote(NAMESPACE)}.audit from ${quote(n.console)}`);
      let caught: unknown;
      try {
        await assertAuthorDrift(database.url, declared, roles);
      } catch (error) {
        caught = error;
      }
      expect((caught as OkmError).code).toBe("OKM1520");
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles(n);
    }
  },
  120_000,
);

postgresTest(
  gate,
  "USAGE on a schema the migration role does not own still refuses with OKM1825",
  async () => {
    const n = names();
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const pool = open({ url: database.url, max: 1 });
    try {
      await createRoles(sql, [n.migration, n.app, n.console]);
      // Owned by the admin, as another catalog's schema is: the migration role can create in it and cannot grant on it.
      await sql.unsafe(`create schema ${quote(NAMESPACE)}`);
      await sql.unsafe(
        `grant create, usage on schema ${quote(NAMESPACE)} to ${quote(n.migration)}`,
      );
      await sql.unsafe(`grant usage on schema ${quote(NAMESPACE)} to ${quote(n.app)}`);
      const declared = declare(n);
      await applyTarget({
        url: database.url,
        target: "default",
        protected: false,
        migrationRole: n.migration,
        schema: NAMESPACE,
        migrations: [
          {
            id: "0001_init",
            catalogHash: "init",
            steps: planMigration({
              before: catalog([]),
              after: declared,
              name: "init",
              schema: NAMESPACE,
            }).steps,
          },
        ],
      }).catch(() => undefined);
      let caught: unknown;
      try {
        await assertRoleHealth(pool, rolesFor(n), declared.objects);
      } catch (error) {
        caught = error;
      }
      expect((caught as OkmError).code).toBe("OKM1825");
      expect(await can(sql, n.console, `select * from ${quote(NAMESPACE)}.ops`)).toBe(false);
    } finally {
      await pool.close();
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles(n);
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a role named in a policy calls the signed-context getters under a signed and an unsigned session",
  async () => {
    const n = names();
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await createRoles(sql, [n.migration, n.app, n.console]);
      await sql.unsafe(`create schema ${quote(NAMESPACE)} authorization ${quote(n.migration)}`);
      await sql.unsafe(`grant usage on schema ${quote(NAMESPACE)} to ${quote(n.app)}`);
      const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });
      const session = sessionSettings(
        { principal: { type: "text" } },
        { signed: { keys: [KEY], maxAge: "30s" } },
      );
      const built = schema({
        tenancy,
        session,
        tables: [
          table(
            "ops",
            { id: t.integer().primaryKey(), tenantId: t.uuid().nullable() },
            {
              tenancy: global("shared"),
              grants: { console: ["select"] },
              policies: () => ({
                read: {
                  for: "select",
                  to: "console",
                  using: { tenantId: tenancy.tenant },
                },
              }),
            },
          ),
        ],
      });
      const roles = rolesFor(n);
      const resolved = {
        ...placeCatalog(built.catalog, NAMESPACE, new Map(), []),
      } as Catalog;
      const withNames = {
        ...resolved,
        objects: resolved.objects.map((object) =>
          object.kind === "policy" && object.definition.roles?.includes("console")
            ? {
                ...object,
                definition: { ...object.definition, roles: [n.console] },
              }
            : object,
        ),
      } as Catalog;
      const declared = attachRoles(
        withNames,
        roles,
        undefined,
        new Map([["ops", { console: ["select"] }]]),
        undefined,
        NAMESPACE,
      );
      const steps = planMigration({
        before: catalog([]),
        after: declared,
        name: "init",
        schema: NAMESPACE,
      }).steps;
      await sql.begin(async (tx) => {
        await tx.unsafe(`set local search_path to ${quote(NAMESPACE)}, public`);
        for (const step of steps) await tx.unsafe(step.sql);
        for (const text of sessionKeySql(NAMESPACE, keyRows([KEY]))) await tx.unsafe(text);
      });
      // The getters run as their caller. The console role holds EXECUTE by name, not only through PUBLIC.
      const acl = await sql<{ ok: boolean }[]>`
        select exists (
          select 1 from pg_proc p
          join pg_namespace s on s.oid = p.pronamespace
          cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          join pg_roles r on r.oid = a.grantee
          where s.nspname = ${NAMESPACE} and p.proname = 'okm_ctx_tenant'
            and r.rolname = ${n.console} and a.privilege_type = 'EXECUTE') as ok`;
      expect(acl[0]?.ok).toBe(true);
      await sql.unsafe(`insert into ${quote(NAMESPACE)}.ops values (1, '${A}'), (2, null)`);
      const signed = createSigner({ keys: [KEY], maxAge: 30_000 }, new Set()).sign(
        { value: A },
        undefined,
      );
      await sql.begin(async (tx) => {
        await tx.unsafe(`set local role ${quote(n.console)}`);
        await tx.unsafe("select set_config('okm.ctx', $1, true)", [signed]);
        const rows = await tx.unsafe(`select id from ${quote(NAMESPACE)}.ops order by id`);
        expect(rows.map((row) => row.id)).toEqual([1]);
        const getter = await tx.unsafe(`select ${quote(NAMESPACE)}.okm_ctx_tenant() as tenant`);
        expect(getter[0]?.tenant).toBe(A);
      });
      await sql.begin(async (tx) => {
        await tx.unsafe(`set local role ${quote(n.console)}`);
        const rows = await tx.unsafe(`select id from ${quote(NAMESPACE)}.ops`);
        expect(rows).toHaveLength(0);
        const getter = await tx.unsafe(`select ${quote(NAMESPACE)}.okm_ctx_tenant() as tenant`);
        expect(getter[0]?.tenant).toBeNull();
      });
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

/** An isolated database, the admin URL in the environment, and every role dropped afterwards. */
async function withAdmin(
  body: (context: {
    url: string;
    sql: Sql;
    n: ReturnType<typeof names>;
    major: number;
    env: string;
  }) => Promise<void>,
): Promise<void> {
  const n = names();
  const env = `OKM_ROLES_USAGE_${n.app}`.toUpperCase();
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    process.env[env] = database.url;
    const version = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
    await body({
      url: database.url,
      sql,
      n,
      major: Number(version[0]?.v ?? 0),
      env,
    });
  } finally {
    delete process.env[env];
    await sql.end({ timeout: 5 });
    await database.close();
    await dropRoles(n);
  }
}

async function selects(sql: Sql, role: string): Promise<boolean> {
  const rows = await sql<
    { ok: boolean }[]
  >`select has_table_privilege(${role}, 'plain', 'SELECT') as ok`;
  return rows[0]?.ok === true;
}

function config(n: ReturnType<typeof names>, member: unknown): MigrateConfig {
  return {
    schema: "./schema.ts",
    roles: {
      migration: { name: n.migration },
      app: { name: n.app },
      console: { name: n.console, memberOf: [member] },
    },
  } as unknown as MigrateConfig;
}

postgresTest(
  gate,
  'roles apply with memberOf: ["app"] grants the app role\'s real name',
  async () => {
    await withAdmin(async ({ sql, n, env, major }) => {
      const apply = await applyRoles(config(n, "app"), env, {}, false);
      expect(apply).toContain(`created ${n.console}`);
      const held = await sql<{ role: string }[]>`
        select r.rolname as role from pg_auth_members m
        join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
        where u.rolname = ${n.console}`;
      expect(held.map((row) => row.role)).toEqual([n.app]);
      expect(major).toBeGreaterThan(0);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "membership options follow the config: inherit true to false updates pg_auth_members, set stays usable",
  async () => {
    await withAdmin(async ({ url, sql, n, env, major }) => {
      await applyRoles(config(n, "app"), env, {}, false);
      await sql.unsafe(`create table plain (id int)`);
      await sql.unsafe(`grant select on plain to ${quote(n.app)}`);
      const options = async (): Promise<{ inherit: boolean; set: boolean }> => {
        // PostgreSQL 15 has no option on a membership: the role's own attribute says it.
        const columns =
          major < 160000
            ? "u.rolinherit as inherit, true as set"
            : "m.inherit_option as inherit, m.set_option as set";
        const rows = await sql.unsafe<{ inherit: boolean; set: boolean }[]>(
          `select ${columns} from pg_auth_members m
           join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member
           where r.rolname = $1 and u.rolname = $2`,
          [n.app, n.console],
        );
        return rows[0] ?? { inherit: false, set: false };
      };
      expect(await options()).toEqual({ inherit: true, set: true });
      expect(await selects(sql, n.console)).toBe(true);
      const again = await applyRoles(
        config(n, { role: "app", inherit: false, set: true }),
        env,
        {},
        false,
      );
      expect(again).toContain(
        major < 160000
          ? `noinherit ${n.console}: `
          : `membership ${n.console} in ${n.app}: with inherit false, set true`,
      );
      expect(await options()).toEqual({ inherit: false, set: true });
      expect(await selects(sql, n.console)).toBe(false);
      expect(await can(sql, n.console, "select 1")).toBe(true);
      await sql.unsafe(`set role ${quote(n.console)}`);
      await sql.unsafe(`set role ${quote(n.app)}`);
      await sql.unsafe("reset role");
      const quiet = await applyRoles(
        config(n, { role: "app", inherit: false, set: true }),
        env,
        {},
        false,
      );
      expect(quiet).not.toMatch(/membership |noinherit /);
      const status = await roleStatus(config(n, { role: "app", inherit: false, set: true }), url);
      const row = status.rows.find((item) => item.name === n.console);
      expect(row?.membershipOptions).toEqual([
        { role: n.app, inherit: false, set: true, admin: false },
      ]);
    });
  },
  120_000,
);
