/**
 * A client builds a table handle when that table is first read, and keeps it for its own life.
 *
 * The count comes from a schema hook: the table-level call of a hook happens once per `tableApi`
 * build. The behaviour tests pin what a user sees on a root and on a derived client, so the lazy
 * build changes nothing but the time a derive costs.
 */

import { expect, test } from "bun:test";

import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { one, schema, sql, t, table } from "../src/dialects/pg/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { open } from "../src/adapters/pg/pglite.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { connectTopology } from "../src/runtime/topology.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, global, via } from "../src/runtime/tenancy/index.js";

const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";

const orgs = table("orgs", { id: t.identity(), name: t.text() });
const items = table("items", { id: t.identity(), title: t.text() });
const plans = table(
  "plans",
  { id: t.identity(), name: t.text() },
  { tenancy: global("shared reference data") },
);

const tenant = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [orgs, items, plans],
});
const plainPlans = table("plans", { id: t.identity(), name: t.text() });
const plain = schema({ casing: "snake", tables: [orgs, plainPlans] });
const ctx = sessionSettings({ userId: { name: "app.user_id", type: "uuid" } });

const DDL = [
  "create table orgs (id bigint generated always as identity primary key, name text not null)",
  "create table plans (id bigint generated always as identity primary key, name text not null)",
  `create table items (
     id bigint generated always as identity primary key,
     tenant_id uuid not null,
     title text not null
   )`,
];

async function fresh(): Promise<DriverPool> {
  const pool = await open();
  for (const statement of DDL) await pool.execute(statement);
  return pool;
}

/** The schema with one more hook that counts the handles built, per table. */
function counted<S extends object>(base: S, built: string[]): S {
  const count = (_target: unknown, hook: { readonly table?: string }): void => {
    if (hook.table !== undefined) built.push(hook.table);
  };
  const hooks = (base as { readonly hooks?: readonly unknown[] }).hooks ?? [];
  return { ...base, hooks: [...hooks, count] } as S;
}

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof OkmError ? error.code : String(error);
  }
  return undefined;
}

type Loose = Record<string, unknown> & {
  table(name: string): unknown;
  use(feature: unknown): Loose;
  for(scope: object): Loose;
  with(values: object): Loose;
  tx<T>(fn: (tx: Loose) => Promise<T>): Promise<T>;
  batch(ops: unknown): Promise<unknown[]>;
  close(): Promise<void>;
};

// `Object.keys` as main printed them before the accessors were shared.
const CLIENT = ["table", "close", "connected", "capabilities", "statements", "tx", "batch", "use"];
const ROOT_KEYS = ["plans", ...CLIENT, "views", "for", "unscoped", "with", "readSql", "writeSql"];
const SCOPED_KEYS = [
  "boards",
  "plans",
  "cards",
  "items",
  ...CLIENT,
  "views",
  "with",
  "readSql",
  "writeSql",
];

test("a derive builds no handle, the first read builds one, a repeat read builds none", async () => {
  const built: string[] = [];
  const pool = await fresh();
  const db = (await connect(pool, {
    schema: counted(tenant, built),
    session: ctx,
  })) as unknown as Loose;
  try {
    expect(built).toEqual([]);

    const scoped = db.for({ tenantId: TENANT });
    const settings = db.with({ userId: TENANT });
    expect(built).toEqual([]);

    expect(scoped.items).toBe(scoped.items);
    expect(built).toEqual(["items"]);
    expect(scoped.table("items")).toBe(scoped.items);
    expect(built).toEqual(["items"]);

    expect(settings.plans).toBe(settings.plans);
    expect(built).toEqual(["items", "plans"]);

    // The root client has its own handles: a handle closes over its session.
    expect(db.plans).not.toBe(settings.plans);
    expect(built).toEqual(["items", "plans", "plans"]);

    await db.tx(async (tx) => {
      const before = built.length;
      await tx.tx(async () => {
        expect(built.length).toBe(before);
      });
      expect(tx.plans).toBe(tx.table("plans"));
      expect(built.length).toBe(before + 1);
    });
  } finally {
    await db.close();
  }
});

test("a root and a derived client list, test and spread the same names", async () => {
  const pool = await fresh();
  const db = (await connect(pool, { schema: plain, session: ctx })) as unknown as Loose;
  try {
    const shape = (client: Loose): readonly string[] => Object.keys(client);
    const names = shape(db);
    expect(names.slice(0, 2)).toEqual(["orgs", "plans"]);
    expect(names).toContain("table");
    for (const client of [db.with({ userId: TENANT }), db.use({ use: () => ({}) })]) {
      expect(shape(client)).toEqual(names);
      expect("orgs" in client && "plans" in client).toBe(true);
      expect("nope" in client).toBe(false);
      const { orgs: a, plans: b, ...rest } = client;
      expect(a).toBe(client.orgs);
      expect(b).toBe(client.plans);
      expect(Object.keys(rest)).toEqual(names.slice(2));
      expect({ ...client }.orgs).toBe(client.orgs);
      expect(code(() => client.table("nope"))).toBe("OKM1120");
    }
    await db.tx(async (tx) => {
      expect(shape(tx).slice(0, 2)).toEqual(["orgs", "plans"]);
    });
  } finally {
    await db.close();
  }
});

test("batch runs across two tables on a client that built nothing before", async () => {
  const built: string[] = [];
  const pool = await fresh();
  const db = (await connect(pool, {
    schema: counted(plain, built),
    session: ctx,
  })) as unknown as Loose;
  try {
    const scoped = db.with({ userId: TENANT });
    const orgsApi = scoped.orgs as { insert(row: object): unknown };
    const plansApi = scoped.plans as { insert(row: object): unknown };
    const rows = await scoped.batch([
      orgsApi.insert({ name: "a" }),
      plansApi.insert({ name: "b" }),
    ]);
    expect(rows.length).toBe(2);
    expect(built.toSorted()).toEqual(["orgs", "plans"]);
  } finally {
    await db.close();
  }
});

test("an unscoped tenant client neither lists nor reaches a tenant table, a scoped one does", async () => {
  const pool = await fresh();
  const db = (await connect(pool, { schema: tenant, session: ctx })) as unknown as Loose;
  try {
    expect("items" in db).toBe(false);
    expect("orgs" in db).toBe(false);
    expect(Object.keys(db)).not.toContain("items");
    expect(db.items).toBeUndefined();
    expect(code(() => db.table("items"))).toBe("OKM1701");
    expect(code(() => db.table("nope"))).toBe("OKM1120");
    expect(Object.keys(db)).toContain("plans");

    const scoped = db.for({ tenantId: TENANT });
    expect("items" in scoped).toBe(true);
    expect(typeof (scoped.items as { find: unknown }).find).toBe("function");
    expect(scoped.table("items")).toBe(scoped.items);
    expect(await (scoped.items as { count(): Promise<number> }).count()).toBe(0);
  } finally {
    await db.close();
  }
});

test("a derived client that touches no table still wraps its pool for the settings", async () => {
  const seen: string[] = [];
  const base = await fresh();
  const reserve = base.reserve?.bind(base);
  if (reserve === undefined) throw new Error("PGlite reserves a connection");
  const spy: DriverPool = {
    ...base,
    execute: (text, params, options) => {
      seen.push(text);
      return base.execute(text, params, options);
    },
    reserve: async () => {
      const conn = await reserve();
      const run = conn.execute.bind(conn);
      return {
        ...conn,
        execute: (text, params, options) => {
          seen.push(text);
          return run(text, params, options);
        },
      };
    },
  };
  const db = (await connect(spy, { schema: plain, session: ctx })) as unknown as Loose;
  try {
    await db.with({ userId: TENANT }).tx(async () => undefined);
    expect(seen.some((text) => text.includes("set_config"))).toBe(true);
  } finally {
    await db.close();
  }
});

const boards = table("boards", { id: t.id({ supplied: true }), name: t.text() });
const cards = table(
  "cards",
  { id: t.id({ supplied: true }), boardId: t.uuid().references("boards") },
  { tenancy: via("board"), relations: { board: one("boards", "boardId") } },
);
const mixed = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [boards, plans, cards, items],
  views: [
    view("itemTitles", { tables: [] }, (q) =>
      q.sql({
        columns: [
          { name: "tenant_id", type: t.uuid() },
          { name: "title", type: t.text() },
        ],
        query: sql`select tenant_id, title from items`,
      }),
    ),
    view("planNames", { tables: [], tenancy: global("shared reference data") }, (q) =>
      q.sql({
        columns: [{ name: "name", type: t.text() }],
        query: sql`select name from plans`,
      }),
    ),
  ],
});

test("a tenancy client lists the tables it shows, and deriving it builds no handle", async () => {
  const built: string[] = [];
  const pool = await open();
  const base = { ...mixed, views: undefined };
  const db = (await connect(pool, {
    schema: counted(base, built),
    session: ctx,
  })) as unknown as Loose;
  try {
    // A view's handle is built by each client, to move it to `views`.
    const views = ["itemTitles", "planNames"];
    built.length = 0;
    const root = db;
    const settings = db.with({ userId: TENANT });
    const scoped = db.for({ tenantId: TENANT });
    expect(built.filter((name) => !views.includes(name))).toEqual([]);

    expect(Object.keys(root)).toEqual(ROOT_KEYS);
    expect(Object.keys(settings)).toEqual(ROOT_KEYS);
    expect(Object.keys(scoped)).toEqual(SCOPED_KEYS);

    for (const client of [root, settings]) {
      expect(Object.keys(client.views as object)).toEqual(["itemTitles", "planNames"]);
      for (const name of ["boards", "cards", "items", "itemTitles", "planNames"]) {
        expect(name in client).toBe(false);
        expect(code(() => client.table(name))).toBe("OKM1701");
      }
    }
    expect(code(() => scoped.table("itemTitles"))).toBe("OKM1120");
    expect(code(() => scoped.table("toString"))).toBe("OKM1120");
  } finally {
    await db.close();
  }
});

test("a topology client builds a table once, however often it is read", async () => {
  const built: string[] = [];
  const db = (await connectTopology(
    { primary: "postgres://primary/db" },
    { schema: counted(plain, built), routing: { probe: 60_000 } },
    () => ({
      capabilities: { transactions: "none", stream: false, listen: false, cancel: false },
      execute: () =>
        Promise.resolve({ rows: [["170000", "PostgreSQL 17.0", null]], count: 1, notices: [] }),
      batch: () => Promise.resolve([]),
      stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
      close: () => Promise.resolve(),
    }),
  )) as unknown as Loose;
  try {
    await (db as unknown as { connected: Promise<unknown> }).connected;
    expect(db.orgs).toBeDefined();
    expect(db.orgs).toBeDefined();
    expect(built).toEqual(["orgs"]);
    expect(db.table("orgs")).toBeDefined();
    expect(built).toEqual(["orgs"]);
  } finally {
    await db.close();
  }
});
