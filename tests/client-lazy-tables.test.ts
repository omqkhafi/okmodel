/**
 * A client builds a table handle the first time the table is read
 * (decision:a-client-builds-a-table-handle-on-first-read).
 *
 * Every handle build calls each client hook once with `table` set, so a
 * `connect({ session })` hook counts the builds. The behaviour tests assert what
 * the eager client did: the same names, the same errors, the same wrapping.
 * Statements that need a server are in `client-lazy-tables-pg.test.ts`.
 */

import { afterEach, expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import { guarded } from "../src/contracts/calls.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import type { SchemaHook } from "../src/dialects/pg/model.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, sql, t, table } from "../src/dialects/pg/index.js";
import { view } from "../src/dialects/pg/view/index.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, global } from "../src/runtime/tenancy/index.js";
import { compositeTenancy } from "../src/runtime/tenancy/composite.js";
import { rlsTenancy } from "../src/runtime/tenancy/rls.js";
import { isWrapped } from "../src/runtime/tenancy/scope-pool.js";

const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21";

type Handle = {
  find(options?: object): Promise<readonly unknown[]>;
  insert(row: object): Promise<unknown>;
};
type Client = Record<string, unknown> & {
  readonly alpha: Handle;
  readonly beta: Handle;
  table(name: string): unknown;
  use(feature: unknown): Client;
  with(values: object): Client;
  for(scope: object): Client;
  unscoped(reason: string): Client;
  tx<T>(run: (tx: Client) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const open_: Client[] = [];
afterEach(async () => {
  for (const client of open_.splice(0)) await client.close();
});

/** The tables whose handles were built, in order. */
let builds: string[] = [];
const count: SchemaHook = (_target, ctx) => {
  if (ctx.table !== undefined) builds.push(ctx.table);
};

/** The builds `run` caused, with its result. */
async function during<T>(run: () => T): Promise<{ value: Awaited<T>; built: string[] }> {
  builds = [];
  const value = await run();
  return { value, built: builds };
}

async function client(
  app: { readonly catalog: unknown },
  hook: SchemaHook = count,
  pool?: DriverPool,
): Promise<Client> {
  const db = (await connect(pool ?? (await open()), {
    schema: app,
    session: { hook },
  } as never)) as unknown as Client;
  open_.push(db);
  await (db as unknown as { connected: Promise<void> }).connected;
  return db;
}

const columns = () => ({ id: t.text().primaryKey() });
const plain = schema({
  tables: [table("alpha", columns()), table("beta", columns()), table("gamma", columns())],
});
const viewed = schema({
  tables: [table("alpha", columns()), table("beta", columns())],
  views: [
    view("ids", { tables: [] }, (q) =>
      q.sql({ columns: [{ name: "id", type: t.text() }], query: sql`select id from alpha` }),
    ),
  ],
});
const tenanted = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [
    table("alpha", columns()),
    table("beta", columns()),
    table("gamma", columns(), { tenancy: global("shared") }),
  ],
});
const composite = schema({
  tenancy: compositeTenancy({ key: ["orgId", "teamId"], type: "uuid" }),
  tables: [
    table("alpha", columns()),
    table("beta", columns()),
    table("gamma", columns(), { tenancy: global("shared") }),
  ],
});

/** The client's own members after the table names, on a root with no hooks of its own. */
const MEMBERS = ["table", "close", "connected", "capabilities", "statements", "tx", "batch", "use"];
const TX_MEMBERS = [...MEMBERS, "afterCommit", "notify", "advisoryLock"];

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof OkmError ? error.code : String(error);
  }
  return undefined;
}

test("connect builds no handle, the first read builds one, and a repeat builds none", async () => {
  builds = [];
  const db = await client(plain);
  expect(builds).toEqual([]);
  const first = await during(() => db.alpha);
  expect(first.built).toEqual(["alpha"]);
  const again = await during(() => [db.alpha, db.table("alpha"), db.alpha]);
  expect(again.built).toEqual([]);
  expect(again.value).toEqual([first.value, first.value, first.value]);
  expect(again.value.every((handle) => handle === first.value)).toBe(true);
});

test("table(name) first and the property second is one handle", async () => {
  const db = await client(plain);
  const first = await during(() => db.table("beta"));
  expect(first.built).toEqual(["beta"]);
  const second = await during(() => db.beta);
  expect(second.built).toEqual([]);
  expect(second.value).toBe(first.value as Handle);
});

test("use() builds no handle and its client builds its own", async () => {
  const db = await client(plain);
  const rootHandle = db.alpha;
  const derive = await during(() => ({ it: db.use(guarded(() => undefined)) }));
  expect(derive.built).toEqual([]);
  const own = await during(() => derive.value.it.alpha);
  expect(own.built).toEqual(["alpha"]);
  expect(own.value).not.toBe(rootHandle);
  expect((await during(() => derive.value.it.alpha)).built).toEqual([]);
});

test("with() builds no handle", async () => {
  const settings = sessionSettings({ userId: { name: "app.user_id", type: "text" } });
  const db = await client(plain, (target, ctx) => {
    count(target, ctx);
    settings.hook(target, ctx);
  });
  const derive = await during(() => ({ it: db.with({ userId: "u" }) }));
  expect(derive.built).toEqual([]);
  expect((await during(() => derive.value.it.beta)).built).toEqual(["beta"]);
});

for (const [label, app, scope] of [
  ["column", tenanted, { tenantId: TENANT }],
  ["composite", composite, { orgId: TENANT, teamId: TENANT }],
] as const) {
  test(`${label} tenancy: the root, for() and unscoped() build no handle`, async () => {
    builds = [];
    const db = await client(app);
    expect(builds).toEqual([]);
    const scoped = await during(() => ({ it: db.for(scope) }));
    expect(scoped.built).toEqual([]);
    expect((await during(() => scoped.value.it.alpha)).built).toEqual(["alpha"]);
    expect((await during(() => db.unscoped("test"))).built).toEqual([]);
  });

  test(`${label} tenancy: an unscoped client does not list or reach tenant tables`, async () => {
    const db = await client(app);
    for (const root of [db, db.use(guarded(() => undefined))]) {
      expect(Object.keys(root)).toEqual(["gamma", ...MEMBERS, "for", "unscoped"]);
      expect("alpha" in root).toBe(false);
      expect((root as Record<string, unknown>).alpha).toBeUndefined();
      expect(code(() => root.table("alpha"))).toBe("OKM1701");
      expect(code(() => root.table("nope"))).toBe("OKM1120");
      expect(root.table("gamma")).toBe(root.gamma);
    }
  });

  test(`${label} tenancy: a scoped client lists and reaches every table`, async () => {
    const scoped = (await client(app)).for(scope);
    expect(Object.keys(scoped)).toEqual(["alpha", "beta", "gamma", ...MEMBERS]);
    expect(scoped.table("alpha")).toBe(scoped.alpha);
    expect(code(() => scoped.table("nope"))).toBe("OKM1120");
  });
}

test("a view builds only its own handle and leaves the client's top level", async () => {
  const pool = await open();
  for (const statement of renderCatalog(viewed.catalog, "public")) await pool.execute(statement);
  builds = [];
  const db = await client(viewed, count, pool);
  expect(builds).toEqual(["ids"]);
  expect(Object.keys(db)).toEqual(["alpha", "beta", ...MEMBERS, "views"]);
  expect("ids" in db).toBe(false);
  expect(code(() => db.table("ids"))).toBe("OKM1120");
  await db.alpha.insert({ id: "a" });
  const views = db.views as { ids: Handle };
  expect(await views.ids.find({ limit: 10 })).toEqual([{ id: "a" }]);
  expect((await during(() => db.use(guarded(() => undefined)))).built).toEqual(["ids"]);
});

test("keys, in, spread and destructuring list what the client has always listed", async () => {
  const db = await client(plain);
  const expected = ["alpha", "beta", "gamma", ...MEMBERS];
  expect(Object.keys(db)).toEqual(expected);
  expect((await during(() => [Object.keys(db), "gamma" in db, "nope" in db])).value).toEqual([
    expected,
    true,
    false,
  ]);
  const { beta } = db;
  expect(beta).toBe(db.table("beta") as Handle);
  const copy = { ...db };
  expect(Object.keys(copy)).toEqual(expected);
  for (const name of ["alpha", "beta", "gamma"]) expect(copy[name]).toBe(db.table(name));
});

test("Object.keys and `in` build nothing, a spread builds what is left", async () => {
  const db = await client(plain);
  expect((await during(() => [Object.keys(db), "gamma" in db])).built).toEqual([]);
  void db.beta;
  expect((await during(() => ({ ...db }))).built).toEqual(["alpha", "gamma"]);
});

test("a handle is a plain data property once it has been read", async () => {
  const db = await client(plain);
  const handle = db.alpha;
  expect(Object.getOwnPropertyDescriptor(db, "alpha")).toEqual({
    value: handle,
    writable: true,
    enumerable: true,
    configurable: true,
  });
});

test("a table property can be replaced before it is read, and table(name) keeps the handle", async () => {
  const db = await client(plain);
  const fake = {};
  const assigned = await during(() => {
    (db as Record<string, unknown>).alpha = fake;
  });
  expect(assigned.built).toEqual([]);
  expect((db as Record<string, unknown>).alpha).toBe(fake);
  expect(db.table("alpha")).not.toBe(fake);
  delete (db as Record<string, unknown>).beta;
  expect("beta" in db).toBe(false);
  expect(db.table("beta")).toBeDefined();
});

test("a frozen client still hands out one handle per table", async () => {
  const db = await client(plain);
  Object.freeze(db);
  const handle = db.alpha;
  expect(handle).toBe(db.alpha);
  expect(handle).toBe(db.table("alpha") as Handle);
});

test("a table named like a client member is the member on the client and the handle in table()", async () => {
  const clash = schema({ tables: [table("batch", columns()), table("alpha", columns())] });
  const db = await client(clash);
  expect(Object.keys(db)).toEqual(["batch", "alpha", ...MEMBERS.filter((m) => m !== "batch")]);
  expect(typeof db.batch).toBe("function");
  expect(typeof (db.table("batch") as Handle).find).toBe("function");
});

test("a guard applies to a handle built after the guard was added", async () => {
  const seen: string[] = [];
  const db = (await client(plain)).use(
    guarded((call) => {
      seen.push(`${call.kind}:${call.table ?? ""}:${call.method}`);
      if (call.kind !== "read") throw new Error("read only");
    }),
  );
  const failure = await Promise.resolve(db.alpha.insert({ id: "a" })).catch(
    (error: unknown) => error,
  );
  expect(failure).toMatchObject({ message: "read only" });
  expect(seen).toEqual(["write:alpha:insert"]);
});

test("tx() and a nested tx() build no handle and keep their own methods", async () => {
  const pool = await open();
  for (const statement of renderCatalog(plain.catalog, "public")) await pool.execute(statement);
  const db = await client(plain, count, pool);
  builds = [];
  await db.tx(async (tx) => {
    expect(builds).toEqual([]);
    expect(Object.keys(tx)).toEqual(["alpha", "beta", "gamma", ...TX_MEMBERS]);
    expect(tx.table("alpha")).toBe(tx.alpha);
    expect(code(() => tx.table("nope"))).toBe("OKM1120");
    expect(builds).toEqual(["alpha"]);
    builds = [];
    await tx.tx(async (inner) => {
      expect(builds).toEqual([]);
      expect(Object.keys(inner)).toEqual(["alpha", "beta", "gamma", ...TX_MEMBERS]);
      expect(inner.alpha).not.toBe(tx.alpha);
      const { beta } = inner;
      expect(beta).toBe(inner.table("beta") as Handle);
      expect(builds).toEqual(["alpha", "beta"]);
    });
  });
});

/** The session a client holds, through the slot `listen(db, ...)` reads. */
function poolOf(db: Client): DriverPool {
  const slot = (db as unknown as Record<symbol, () => { pool: DriverPool }>)[
    Symbol.for("okm.listen")
  ];
  return slot!().pool;
}

test("a with() client has its settings on the pool before any table is read", async () => {
  const settings = sessionSettings({ userId: { name: "app.user_id", type: "text" } });
  const db = await client(plain, (target, ctx) => {
    count(target, ctx);
    settings.hook(target, ctx);
  });
  builds = [];
  const scoped = db.with({ userId: "u-1" });
  const result = await poolOf(scoped).execute("select current_setting('app.user_id', true)");
  expect(result.rows[0]?.[0]).toBe("u-1");
  await scoped.tx(async (tx) => {
    const inside = await poolOf(tx).execute("select current_setting('app.user_id', true)");
    expect(inside.rows[0]?.[0]).toBe("u-1");
  });
  expect(builds).toEqual([]);
});

test("a client that skipped a required with() refuses statements before any table is read", async () => {
  const settings = sessionSettings({
    userId: { name: "app.user_id", type: "text", required: true },
  });
  const pool = await open();
  const db = (await connect(pool, {
    schema: plain,
    session: settings,
  } as never)) as unknown as Client;
  open_.push(db);
  const failure = await poolOf(db)
    .execute("select 1")
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: "OKM1709" });
});

test("an rls client is armed before any table is read", async () => {
  const app = schema({
    tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),
    tables: [table("alpha", columns()), table("beta", columns())],
  });
  const db = (await connect(await open(), { schema: app })) as unknown as Client;
  open_.push(db);
  await (db as unknown as { connected: Promise<void> }).connected.catch(() => undefined);
  expect(typeof db["~rls"]).toBe("function");
  expect(isWrapped(poolOf(db))).toBe(false);
  const scoped = db.for({ tenantId: TENANT });
  expect(typeof scoped["~rls"]).toBe("function");
  expect(isWrapped(poolOf(scoped))).toBe(true);
  expect(isWrapped(poolOf(db.unscoped("test")))).toBe(true);
});
