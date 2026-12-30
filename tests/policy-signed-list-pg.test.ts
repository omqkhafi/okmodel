/**
 * Signed session handles inside `okmodel/expr` helpers, on real Postgres.
 *
 * The signed handle is a call to the getter of its key. `any ((select ...))` is a subquery of
 * rows, so the list has to print with its cast outside the subselect. Each namespace runs the
 * closed loop (`generate init`, `migrate apply`, `check`, `migrate verify`, `pull`, `check` on
 * the pulled project, and a baseline on it), then reads and writes as a role that owns nothing.
 *
 * The last test has the handle as the element of `includes()` and inside `coalesce()`. Its getter
 * has to follow the namespace there too, or `migrate apply` names a function that does not exist.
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

const HELPERS_PROGRAM = `import { schema, table, t } from "okmodel/pg";
import { and, coalesce, includes } from "okmodel/expr";
import "okmodel/policy";
import { sessionSettings } from "okmodel/session";
import { rlsTenancy } from "okmodel/tenancy";

const session = sessionSettings(
  { principal: { type: "uuid" }, scopes: { type: "text[]" }, scope: { type: "text" } },
  { signed: { keys: [${JSON.stringify(KEY)}], maxAge: "30s" } },
);
const h = session.handles;
const tenancy = rlsTenancy({ key: "tenantId", type: "uuid" });

const posts = table(
  "posts",
  { id: t.integer().primaryKey(), area: t.text() },
  {
    policies: () => ({
      element: {
        as: "restrictive",
        for: "select",
        to: "public",
        using: and([includes(h.scopes, h.scope), { area: h.scope }]),
      },
    }),
  },
);
const files = table(
  "files",
  { id: t.integer().primaryKey(), area: t.text() },
  {
    policies: () => ({
      nested: {
        as: "restrictive",
        for: "select",
        to: "public",
        using: and([
          includes(h.scopes, coalesce(h.scope, "none")),
          { area: coalesce(h.scope, "none") },
          { tenantId: coalesce(tenancy.tenant, "${OTHER_TENANT}") },
        ]),
      },
    }),
  },
);

export default schema({ tenancy, session, tables: [posts, files] });
`;

/** A context the database accepts: a tenant, the principal, the scopes, and one scope or none. */
function context(tenant: string, scopes: readonly string[], scope?: string): string {
  return createSigner({ keys: [KEY], maxAge: 30_000 }, new Set(["scopes"])).sign(
    { value: tenant },
    [
      ["principal", ME],
      ["scopes", JSON.stringify(scopes)],
      ...(scope === undefined ? [] : [["scope", scope] as const]),
    ],
  );
}

/** Runs `use` as a new login that has the grants on the seeded tables and nothing else. */
async function asAppRole(
  url: string,
  namespace: string,
  tables: Readonly<Record<string, { readonly grant: string; readonly rows: string }>>,
  use: (sql: ReturnType<typeof openPostgres>) => Promise<void>,
): Promise<void> {
  const role = `list_app_${namespace}_${String(process.pid)}`;
  const admin = openPostgres(url);
  try {
    await admin.unsafe(`create role ${role} login password '${PASSWORD}' nosuperuser nobypassrls`);
    await admin.unsafe(`grant usage on schema ${namespace} to ${role}`);
    for (const [name, { grant, rows }] of Object.entries(tables)) {
      await admin.unsafe(`grant ${grant} on ${namespace}.${name} to ${role}`);
      await admin.unsafe(`insert into ${namespace}.${name} ${rows}`);
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
  const next = new URL(url);
  next.username = role;
  next.password = PASSWORD;
  const app = openPostgres(next.toString());
  try {
    await use(app);
  } finally {
    await app.end({ timeout: 5 });
    const owner = openPostgres(url);
    try {
      await owner.unsafe(`drop owned by ${role}`);
      await owner.unsafe(`drop role ${role}`);
    } finally {
      await owner.end({ timeout: 5 });
    }
  }
}

async function assertScopes(
  sql: ReturnType<typeof openPostgres>,
  namespace: string,
): Promise<void> {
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
        const invoices = {
          grant: "select, insert, update",
          rows: `(id, "tenantId", "ownerId") values (1, '${TENANT}', '${ME}'), (2, '${TENANT}', '${THEM}'), (3, '${OTHER_TENANT}', '${THEM}')`,
        };
        await asAppRole(database.url, namespace, { invoices }, (sql) =>
          assertScopes(sql, namespace),
        );
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}

postgresTest(
  gate,
  "signed handles as the element of includes() and inside coalesce(): applies, checks, and narrows rows in oke",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(HELPERS_PROGRAM, database.url, {
        config: `namespace: "oke"`,
      });
      if (outcome.kind !== "passed") {
        throw new Error(`closed loop ${outcome.kind}: ${JSON.stringify(outcome)}`);
      }
      const seeded = {
        grant: "select",
        rows: `(id, "tenantId", area) values (1, '${TENANT}', 'a'), (2, '${TENANT}', 'b'), (3, '${TENANT}', 'none'), (4, '${OTHER_TENANT}', 'a')`,
      };
      await asAppRole(database.url, "oke", { posts: seeded, files: seeded }, async (sql) => {
        /** The ids of both tables that a context reads: `[posts, files]`. */
        const read = async (
          scopes: readonly string[],
          scope?: string,
          tenant = TENANT,
        ): Promise<readonly number[][]> =>
          sql.begin(async (tx) => {
            await tx.unsafe("select set_config('okm.ctx', $1, true)", [
              context(tenant, scopes, scope),
            ]);
            const ids: number[][] = [];
            for (const name of ["posts", "files"]) {
              const rows = await tx.unsafe(`select id from oke.${name} order by id`);
              ids.push(rows.map((row) => Number(row.id)));
            }
            return ids;
          });
        expect(await read(["a", "b"], "a")).toEqual([[1], [1]]);
        expect(await read(["a", "b"], "b")).toEqual([[2], [2]]);
        expect(await read(["a"], "a", OTHER_TENANT)).toEqual([[4], [4]]);
        // The scope is not in the list.
        expect(await read(["b"], "a")).toEqual([[], []]);
        // With no scope the element is null, and coalesce() falls back.
        expect(await read(["a", "none"])).toEqual([[], [3]]);
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);
