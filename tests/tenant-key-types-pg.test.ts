/**
 * Every tenant key type the handbook names works through `db.for()` for every verb.
 *
 * `columnTenancy` is proved for uuid, text, int, and bigint on find, one, count, insert with
 * returning, update, and delete. `compositeTenancy` and `rlsTenancy` are proved with an int key
 * on find and update. A second tenant's row is in the table every time, so a verb that dropped
 * the tenant predicate would show it.
 */

import { expect } from "bun:test";
import type { Sql } from "postgres";

import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy, compositeTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";

const gate = await loadPostgresGate();

/** The two tenants of each key type, as the application passes them to `for()`. */
const KEYS = {
  uuid: ["01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21", "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c22"],
  text: ["acme", "globex"],
  integer: [7, 8],
  bigint: ["5000000001", "5000000002"],
} as const;

const notes = table("notes", { id: t.identity(), title: t.text() });

/** Opens a connection on a fresh schema with the tables created from the catalog. */
async function withApp<T>(
  app: ReturnType<typeof schema>,
  body: (db: ReturnType<typeof connect>, sql: Sql) => Promise<T>,
): Promise<T> {
  return withPostgresSchema(async (sql, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
    const db = connect(primaryUrl(), { schema: app, searchPath: name, max: 1 });
    try {
      await db.connected;
      return await body(db, sql);
    } finally {
      await db.close();
    }
  });
}

/** The same, as a role that row-level security applies to: not the owner, not a superuser. */
async function withRlsApp<T>(
  app: ReturnType<typeof schema>,
  body: (db: ReturnType<typeof connect>) => Promise<T>,
): Promise<T> {
  return withPostgresSchema(async (admin, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
    const role = `r_${name}`;
    try {
      await admin.unsafe(
        `create role ${role} login password 'rlsappsecret' nosuperuser nobypassrls`,
      );
      await admin.unsafe(`grant connect on database okm to ${role}`);
      await admin.unsafe(`grant usage on schema ${name} to ${role}`);
      await admin.unsafe(
        `grant select, insert, update, delete on all tables in schema ${name} to ${role}`,
      );
      const url = new URL(primaryUrl());
      url.username = role;
      url.password = "rlsappsecret";
      const pool = open({ url: url.toString(), searchPath: name, max: 1 });
      const db = connect(pool, { schema: app });
      try {
        await db.connected;
        return await body(db);
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await admin.unsafe(`drop owned by ${role} cascade`).catch(() => undefined);
      await admin.unsafe(`drop role if exists ${role}`);
    }
  });
}

type Tenant = Record<string, unknown>;
type Rows = {
  insert(rows: unknown, options?: unknown): Promise<unknown>;
  find(args?: unknown): Promise<readonly Record<string, unknown>[]>;
  one(args?: unknown): Promise<Record<string, unknown> | null>;
  count(args?: unknown): Promise<number>;
  update(args: unknown, options?: unknown): Promise<unknown>;
  delete(args: unknown, options?: unknown): Promise<unknown>;
};

/** Each tenant has a row called "mine" or "theirs", so a dropped predicate shows. */
async function seed(
  db: ReturnType<typeof connect>,
  scope: (key: unknown) => Tenant,
  keys: readonly [unknown, unknown],
): Promise<readonly [Rows, Rows]> {
  const own = (db as unknown as { for(input: Tenant): { notes: Rows } }).for(scope(keys[0]));
  const other = (db as unknown as { for(input: Tenant): { notes: Rows } }).for(scope(keys[1]));
  await own.notes.insert({ title: "mine" });
  await other.notes.insert({ title: "theirs" });
  return [own.notes, other.notes];
}

for (const type of ["uuid", "text", "integer", "bigint"] as const) {
  const app = schema({
    casing: "snake",
    tenancy: columnTenancy({ key: "tenantId", type }),
    tables: [notes],
  });
  const keys = KEYS[type];
  const run = (body: (own: Rows, other: Rows, sql: Sql) => Promise<void>) => () =>
    withApp(app, async (db, sql) => {
      const [own, other] = await seed(db, (key) => ({ tenantId: key }), keys);
      await body(own, other, sql);
    });

  postgresTest(
    gate,
    `columnTenancy ${type} key: find returns only the tenant's rows`,
    run(async (own) => {
      expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["mine"]);
    }),
    20_000,
  );
  postgresTest(
    gate,
    `columnTenancy ${type} key: one reads the tenant's row and not another tenant's`,
    run(async (own) => {
      expect((await own.one({ where: { title: "mine" } }))?.title).toBe("mine");
      expect(await own.one({ where: { title: "theirs" } })).toBeNull();
    }),
    20_000,
  );
  postgresTest(
    gate,
    `columnTenancy ${type} key: count counts only the tenant's rows`,
    run(async (own) => {
      expect(await own.count()).toBe(1);
    }),
    20_000,
  );
  postgresTest(
    gate,
    `columnTenancy ${type} key: insert with returning stamps the key and returns the row`,
    run(async (own, _other, sql) => {
      const row = (await own.insert({ title: "more" }, { returning: ["id", "title"] })) as {
        title: string;
      };
      expect(row.title).toBe("more");
      const stored = await sql.unsafe(
        "select tenant_id::text as tenant from notes where title = 'more'",
      );
      expect(stored.map((item) => item.tenant)).toEqual([String(keys[0])]);
    }),
    20_000,
  );
  postgresTest(
    gate,
    `columnTenancy ${type} key: update changes the tenant's rows and leaves another tenant's alone`,
    run(async (own, other) => {
      expect(await own.update({ where: { title: "mine" }, set: { title: "changed" } })).toEqual({
        count: 1,
      });
      expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["changed"]);
      expect((await other.find({ limit: 10 })).map((row) => row.title)).toEqual(["theirs"]);
    }),
    20_000,
  );
  postgresTest(
    gate,
    `columnTenancy ${type} key: delete removes the tenant's rows and leaves another tenant's alone`,
    run(async (own, other) => {
      expect(await own.delete({ where: { title: "mine" } })).toEqual({ count: 1 });
      expect(await own.count()).toBe(0);
      expect(await other.count()).toBe(1);
    }),
    20_000,
  );
}

for (const fields of [["orgId"], ["orgId", "teamId"]] as const) {
  const composite = schema({
    casing: "snake",
    tenancy: compositeTenancy({ key: fields, type: "integer" }),
    tables: [notes],
  });
  const scope = (key: unknown): Tenant => ({
    orgId: key,
    ...(fields.length === 2 ? { teamId: 3 } : {}),
  });
  const label = `compositeTenancy with an int key list of ${String(fields.length)}`;

  postgresTest(
    gate,
    `${label}: find returns only the tenant's rows`,
    () =>
      withApp(composite, async (db) => {
        const [own] = await seed(db, scope, KEYS.integer);
        expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["mine"]);
      }),
    20_000,
  );

  postgresTest(
    gate,
    `${label}: update changes the tenant's rows and leaves another tenant's alone`,
    () =>
      withApp(composite, async (db) => {
        const [own, other] = await seed(db, scope, KEYS.integer);
        await own.update({ where: { title: "mine" }, set: { title: "changed" } });
        expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["changed"]);
        expect((await other.find({ limit: 10 })).map((row) => row.title)).toEqual(["theirs"]);
      }),
    20_000,
  );
}

postgresTest(
  gate,
  "rlsTenancy with an int key: find returns only the tenant's rows",
  () =>
    withRlsApp(
      schema({
        casing: "snake",
        tenancy: rlsTenancy({ key: "tenantId", type: "integer" }),
        tables: [notes],
      }),
      async (db) => {
        const [own] = await seed(db, (key) => ({ tenantId: key }), KEYS.integer);
        expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["mine"]);
      },
    ),
  20_000,
);

postgresTest(
  gate,
  "rlsTenancy with an int key: update changes the tenant's rows and leaves another tenant's alone",
  () =>
    withRlsApp(
      schema({
        casing: "snake",
        tenancy: rlsTenancy({ key: "tenantId", type: "integer" }),
        tables: [notes],
      }),
      async (db) => {
        const [own, other] = await seed(db, (key) => ({ tenantId: key }), KEYS.integer);
        await own.update({ where: { title: "mine" }, set: { title: "changed" } });
        expect((await own.find({ limit: 10 })).map((row) => row.title)).toEqual(["changed"]);
        expect((await other.find({ limit: 10 })).map((row) => row.title)).toEqual(["theirs"]);
      },
    ),
  20_000,
);
