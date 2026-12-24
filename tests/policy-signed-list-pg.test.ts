/**
 * `includes()` on a list handle of a signed session, on real Postgres.
 *
 * The signed handle is a call to the getter of its key. `any ((select ...))` is a subquery of
 * rows, so the list has to print with its cast outside the subselect. Each namespace runs the
 * closed loop (`generate init`, `migrate apply`, `check`, `migrate verify`, `pull`, `check` on
 * the pulled project, and a baseline on it), then reads and writes as a role that owns nothing.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { createSigner } from "../src/runtime/session/signed.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

const KEY = "k".repeat(40);
const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c01";
const OTHER_TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c02";
const ME = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c03";
const THEM = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c04";
const PASSWORD = "listapp";

const PROGRAM = `import { schema, table, t } from "okmodel/pg";
import { and, includes, or } from "okmodel/expr";
import "okmodel/policy";
import { sessionSettings } from "okmodel/session";
import { rlsTenancy } from "okmodel/tenancy";

const session = sessionSettings(
  { principal: { type: "uuid" }, scopes: { type: "text[]" } },
  { signed: { keys: [${JSON.stringify(KEY)}], maxAge: "30s" } },
);
const h = session.handles;

const invoices = table(
  "invoices",
  { id: t.integer().primaryKey(), ownerId: t.uuid() },
  {
    policies: () => ({
      read: {
        as: "restrictive",
        for: "select",
        to: "public",
        using: or([includes(h.scopes, "invoices:read"), and([includes(h.scopes, "invoices:read:own"), { ownerId: h.principal }])]),
      },
      add: {
        as: "restrictive",
        for: "insert",
        to: "public",
        check: or([includes(h.scopes, "invoices:write"), and([includes(h.scopes, "invoices:write:own"), { ownerId: h.principal }])]),
      },
      edit: {
        as: "restrictive",
        for: "update",
        to: "public",
        using: or([includes(h.scopes, "invoices:write"), and([includes(h.scopes, "invoices:write:own"), { ownerId: h.principal }])]),
        check: or([includes(h.scopes, "invoices:write"), and([includes(h.scopes, "invoices:write:own"), { ownerId: h.principal }])]),
      },
    }),
  },
);

export default schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
  session,
  tables: [invoices],
});
`;

/** A context the database accepts: a tenant, the principal, and the scopes. */
function context(tenant: string, scopes: readonly string[]): string {
  return createSigner({ keys: [KEY], maxAge: 30_000 }, new Set(["scopes"])).sign(
    { value: tenant },
    [
      ["principal", ME],
      ["scopes", JSON.stringify(scopes)],
    ],
  );
}

/** Grants a new login the table and nothing else. Returns its URL. */
async function appRole(url: string, namespace: string): Promise<{ url: string; role: string }> {
  const role = `list_app_${namespace}_${String(process.pid)}`;
  const admin = openPostgres(url);
  try {
    await admin.unsafe(`create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`);
    await admin.unsafe(`grant usage on schema ${namespace} to ${role}`);
    await admin.unsafe(`grant select, insert, update on ${namespace}.invoices to ${role}`);
    await admin.unsafe(
      `insert into ${namespace}.invoices (id, "tenantId", "ownerId") values (1, '${TENANT}', '${ME}'), (2, '${TENANT}', '${THEM}'), (3, '${OTHER_TENANT}', '${THEM}')`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
  const next = new URL(url);
  next.username = role;
  next.password = PASSWORD;
  return { url: next.toString(), role };
}

async function assertScopes(url: string, namespace: string): Promise<void> {
  const app = await appRole(url, namespace);
  const sql = openPostgres(app.url);
  const table = `${namespace}.invoices`;
  /** Runs one statement under a context and returns the ids it gave back. */
  const ids = async (
    scopes: readonly string[],
    statement: string,
    tenant = TENANT,
  ): Promise<number[]> =>
    sql.begin(async (tx) => {
      await tx.unsafe("select set_config('okm.ctx', $1, true)", [context(tenant, scopes)]);
      return (await tx.unsafe(statement)).map((row) => Number(row.id));
    });
  const read = `select id from ${table} order by id`;
  const insert = (id: number, owner: string): string =>
    `insert into ${table} (id, "tenantId", "ownerId") values (${String(id)}, '${TENANT}', '${owner}') returning id`;
  const give = (id: number, owner: string): string =>
    `update ${table} set "ownerId" = '${owner}' where id = ${String(id)} returning id`;
  const refused = /row-level security/;
  try {
    expect(await ids(["invoices:read"], read)).toEqual([1, 2]);
    expect(await ids(["invoices:read:own"], read)).toEqual([1]);
    expect(await ids(["invoices:write"], read)).toEqual([]);
    expect(await ids([], read)).toEqual([]);
    // The general scope stays inside the tenant of the context.
    expect(await ids(["invoices:read"], read, OTHER_TENANT)).toEqual([3]);
    expect(
      await ids(["invoices:read"], `select id from ${table} where id < 3`, OTHER_TENANT),
    ).toEqual([]);

    // The reader sees every row of the tenant, so a refusal below is the write check.
    const own = ["invoices:read", "invoices:write:own"];
    expect(await ids(own, insert(10, ME))).toEqual([10]);
    await expect(ids(own, insert(11, THEM))).rejects.toThrow(refused);
    await expect(ids(own, give(1, THEM))).rejects.toThrow(refused);
    expect(await ids(own, give(2, ME))).toEqual([]);
    expect(await ids(["invoices:read", "invoices:write"], give(1, THEM))).toEqual([1]);
    await expect(ids(["invoices:read"], insert(12, ME))).rejects.toThrow(refused);
  } finally {
    await sql.end({ timeout: 5 });
    const admin = openPostgres(url);
    try {
      await admin.unsafe(`drop owned by ${app.role}`);
      await admin.unsafe(`drop role ${app.role}`);
    } finally {
      await admin.end({ timeout: 5 });
    }
  }
}

for (const namespace of ["public", "oke"]) {
  postgresTest(
    gate,
    `signed list handle in includes(): applies, checks, pulls, and narrows rows in ${namespace}`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(PROGRAM, database.url, {
          // The loop forgets the ledger by its `public` names, so only that run baselines.
          baseline: namespace === "public",
          ...(namespace === "public" ? {} : { config: `namespace: "${namespace}"` }),
        });
        if (outcome.kind !== "passed") {
          throw new Error(`closed loop ${outcome.kind}: ${JSON.stringify(outcome)}`);
        }
        await assertScopes(database.url, namespace);
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
