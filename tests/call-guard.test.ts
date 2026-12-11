/**
 * `db.use(guarded(fn))`: a call is refused before any statement is built.
 *
 * Real PGlite. A counting wrapper sits between the client and the pool, so
 * "no statement was sent" is a number the test reads, not a claim.
 */

import { Lock, Wait } from "../src/runtime/pg/lock.js";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { open } from "../src/adapters/pg/pglite.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { guarded, type Call, type CallGuard } from "../src/contracts/calls.js";
import { OkmError } from "../src/contracts/error.js";
import { fragment, raw, registerRawLock, trusted } from "../src/dialects/pg/index.js";
import { rawStatementKey } from "../src/dialects/pg/raw-key.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect } from "../src/runtime/pg/pglite.js";
import { app, CHILD, NODE, TAG, TENANT_A, tenantApp } from "./call-guard-schema.js";

const u = (n: number): string =>
  `01890c5a-8f0e-7c3a-9b2d-6e4f1a0e${n.toString(16).padStart(4, "0")}`;

class Refused extends Error {
  readonly call: Call;
  constructor(call: Call) {
    super(`${call.method} is not allowed here`);
    this.call = call;
  }
}

/** The read-only capability from the brief. */
const readOnly: CallGuard = (call) => {
  if (call.kind !== "read") throw new Refused(call);
};

/** The dry run from the brief. */
class DryRun extends Error {
  readonly table: string | undefined;
  readonly method: string;
  constructor(table: string | undefined, method: string) {
    super(`dry run: ${method}`);
    this.table = table;
    this.method = method;
  }
}
const dryRun: CallGuard = (call) => {
  if (call.kind === "write") throw new DryRun(call.table, call.method);
};

/** No raw SQL in a flow. */
const noRaw: CallGuard = (call) => {
  if (call.kind === "raw") throw new Refused(call);
};

let sent = 0;

/** A pool that counts the statements the client sends, and passes them on. */
function counting(pool: DriverPool): DriverPool {
  return new Proxy(pool, {
    get(inner, key) {
      const value = Reflect.get(inner, key) as unknown;
      if (key === "execute" || key === "batch") {
        return (...args: unknown[]) => {
          sent += 1;
          return (value as (...a: unknown[]) => unknown).apply(inner, args);
        };
      }
      if (key === "reserve" && typeof value === "function") {
        return async () => {
          const conn = await (value as () => Promise<Record<string, unknown>>).call(inner);
          return new Proxy(conn, {
            get(c, k) {
              const member = Reflect.get(c, k) as unknown;
              if ((k === "execute" || k === "batch") && typeof member === "function") {
                return (...args: unknown[]) => {
                  sent += 1;
                  return (member as (...a: unknown[]) => unknown).apply(c, args);
                };
              }
              return typeof member === "function" ? member.bind(c) : member;
            },
          });
        };
      }
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

async function rejection(work: PromiseLike<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

let pool: DriverPool;
let db: Awaited<ReturnType<typeof connect<typeof app>>>;
let tenantPool: DriverPool;
let tenantDb: Awaited<ReturnType<typeof connect<typeof tenantApp>>>;

beforeAll(async () => {
  registerRawLock({
    version: 1,
    dialect: "postgres",
    catalogHash: "h",
    statements: {
      [rawStatementKey("select 1 as n")]: {
        sql: "select 1 as n",
        kind: "read",
        params: [],
        columns: [{ name: "n", pgType: "integer", nullable: false }],
      },
    },
  });
  pool = await open();
  for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
  db = await connect(counting(pool), { schema: app });
  await db.connected;
  await db.nodes.insert({ id: NODE, parentId: null, name: "root" });
  await db.nodes.insert({ id: CHILD, parentId: NODE, name: "leaf" });
  await db.tags.insert({ id: TAG, name: "t" });
  await db.notes.insert({ id: u(1), body: "hello" });
  tenantPool = await open();
  for (const statement of renderCatalog(tenantApp.catalog, "public")) {
    await tenantPool.execute(statement);
  }
  tenantDb = await connect(counting(tenantPool), { schema: tenantApp });
  await tenantDb.connected;
});

afterAll(async () => {
  // The raw lock registry is process-global: drop it before anything that can throw,
  // so a typed-raw file that runs after this one never reads this lock.
  registerRawLock(undefined);
  await db.close();
  await tenantDb.close();
});

/** Runs `work`, and returns how many statements it sent and what it threw. */
async function refused(
  work: () => PromiseLike<unknown>,
): Promise<{ sent: number; error: unknown }> {
  const before = sent;
  const error = await rejection(work());
  return { sent: sent - before, error };
}

// --- read-only capability --------------------------------------------------

const reads: readonly (readonly [string, (ro: typeof db) => PromiseLike<unknown>])[] = [
  ["find", (ro) => ro.nodes.find({ limit: 10 })],
  ["one", (ro) => ro.nodes.one({ where: { id: NODE } })],
  ["count", (ro) => ro.nodes.count()],
  ["exists", (ro) => ro.nodes.exists({ where: { id: NODE } })],
  ["page", (ro) => ro.nodes.page({ limit: 5, orderBy: { id: "asc" } })],
  ["aggregate", (ro) => ro.nodes.aggregate({ count: true })],
  ["descendants", (ro) => ro.nodes.descendants(NODE, { relation: "children", limit: 10 })],
  ["ancestors", (ro) => ro.nodes.ancestors(CHILD, { relation: "parent", limit: 10 })],
  ["views.find", (ro) => ro.views.noteBodies.find({ limit: 5 })],
];

for (const [name, run] of reads) {
  test(`a read-only client lets ${name} through`, async () => {
    const ro = db.use(guarded(readOnly));
    const before = sent;
    await run(ro);
    expect(sent).toBeGreaterThan(before);
  });
}

const writes: readonly (readonly [string, (ro: typeof db) => PromiseLike<unknown>])[] = [
  ["insert", (ro) => ro.nodes.insert({ id: u(10), parentId: null, name: "n" })],
  ["update", (ro) => ro.nodes.update({ where: { id: NODE }, set: { name: "z" } })],
  ["delete", (ro) => ro.nodes.delete({ where: { id: NODE } })],
  ["archive", (ro) => ro.nodes.archive({ where: { id: NODE } })],
  ["restore", (ro) => ro.nodes.restore({ where: { id: NODE } })],
  ["sync", (ro) => ro.nodes.sync(NODE, "tags", [TAG])],
  ["move", (ro) => ro.cards.move(NODE, { before: CHILD })],
  ["views.refresh", (ro) => ro.views.noteTotals.refresh()],
  ["batch", (ro) => ro.batch([db.nodes.delete({ where: { id: NODE } })])],
];

for (const [name, run] of writes) {
  test(`a read-only client refuses ${name} and sends nothing`, async () => {
    const out = await refused(() => run(db.use(guarded(readOnly))));
    expect(out.error).toBeInstanceOf(Refused);
    expect(out.sent).toBe(0);
  });
}

test("the guard sees the kind, the method and the table", async () => {
  const seen: Call[] = [];
  const spy = db.use(
    guarded((call) => {
      seen.push(call);
    }),
  );
  await spy.nodes.find({ limit: 1 });
  await spy.nodes.insert({ id: u(11), parentId: null, name: "n" });
  await spy.nodes.delete({ where: { id: u(11) } });
  expect(seen).toEqual([
    { kind: "read", method: "find", table: "nodes" },
    { kind: "write", method: "insert", table: "nodes" },
    { kind: "write", method: "delete", table: "nodes" },
  ]);
});

test("the guard's own error reaches the caller unchanged", async () => {
  const error = await rejection(
    db.use(guarded(readOnly)).nodes.insert({ id: u(12), parentId: null, name: "n" }),
  );
  expect(error).toBeInstanceOf(Refused);
  expect(error).not.toBeInstanceOf(OkmError);
  expect((error as Refused).call).toEqual({ kind: "write", method: "insert", table: "nodes" });
});

test("a refusal comes before validation builds anything", async () => {
  const bad = { id: "not-a-uuid", parentId: null, name: "n" };
  const error = await rejection(db.use(guarded(readOnly)).nodes.insert(bad));
  expect(error).toBeInstanceOf(Refused);
  const control = await rejection(db.nodes.insert(bad));
  expect(control).toBeInstanceOf(OkmError);
});

test("a refused call is a rejected handle, so it does not throw when it is made", async () => {
  const handle = db.use(guarded(readOnly)).nodes.insert({ id: u(13), parentId: null, name: "n" });
  expect(await rejection(handle.sql())).toBeInstanceOf(Refused);
  expect(await rejection(handle.inspect())).toBeInstanceOf(Refused);
});

test("a removed validation member is undefined on a plain client and on a guarded one", () => {
  const member = (table: unknown, method: string, name: string): unknown =>
    Reflect.get(Reflect.get(table as object, method) as object, name);
  for (const client of [db, db.use(guarded(readOnly))]) {
    for (const [method, name] of [
      ["insert", "check"],
      ["insert", "validate"],
      ["update", "validate"],
    ] as const) {
      expect(member(client.notes, method, name)).toBeUndefined();
    }
    expect(Object.keys(Reflect.get(client.notes, "insert") as object)).not.toContain("check");
  }
});

test("a locking find is a write: a read-only client refuses it, and a plain find in tx passes", async () => {
  const ro = db.use(guarded(readOnly));
  const out = await refused(() =>
    ro.tx((t) => t.nodes.find({ lock: Lock.update, where: { id: NODE }, limit: 1 })),
  );
  expect(out.error).toBeInstanceOf(Refused);
  expect((out.error as Refused).call).toEqual({ kind: "write", method: "find", table: "nodes" });
  const rows = await ro.tx((t) => t.nodes.find({ where: { id: NODE }, limit: 1 }));
  expect(rows).toHaveLength(1);
});

test("the client inside tx() keeps the guard", async () => {
  const out = await refused(() =>
    db.use(guarded(readOnly)).tx((t) => t.nodes.insert({ id: u(14), parentId: null, name: "n" })),
  );
  expect(out.error).toBeInstanceOf(Refused);
  expect(await db.nodes.exists({ where: { id: u(14) } })).toBe(false);
});

test("guarded() inside tx() stays on the transaction's connection", async () => {
  const stop = new Error("roll back");
  const seen: unknown[] = [];
  const error = await rejection(
    db.tx(async (t) => {
      await t.nodes.insert({ id: u(60), parentId: null, name: "inside" });
      const ro = t.use(guarded(readOnly));
      seen.push(await ro.nodes.exists({ where: { id: u(60) } }));
      seen.push(await rejection(ro.nodes.delete({ where: { id: u(60) } })));
      throw stop;
    }),
  );
  expect(error).toBe(stop);
  expect(seen[0]).toBe(true);
  expect(seen[1]).toBeInstanceOf(Refused);
  expect(await db.nodes.exists({ where: { id: u(60) } })).toBe(false);
});

test("advisoryLock and notify inside tx() are writes", async () => {
  const ro = db.use(guarded(readOnly));
  const lock = await refused(() => ro.tx((t) => t.advisoryLock("k")));
  expect(lock.error).toBeInstanceOf(Refused);
  expect((lock.error as Refused).call).toEqual({ kind: "write", method: "advisoryLock" });
  // The option that does not wait takes the lock too, so it is the same write.
  const attempt = await refused(() => ro.tx((t) => t.advisoryLock("k", { wait: Wait.skip })));
  expect(attempt.error).toBeInstanceOf(Refused);
  expect((attempt.error as Refused).call).toEqual({ kind: "write", method: "advisoryLock" });
  const nowait = await refused(() => ro.tx((t) => t.advisoryLock("k", { wait: Wait.nowait })));
  expect(nowait.error).toBeInstanceOf(Refused);
  expect((nowait.error as Refused).call).toEqual({ kind: "write", method: "advisoryLock" });
  const notify = await refused(() => ro.tx((t) => t.notify("chan")));
  expect(notify.error).toBeInstanceOf(Refused);
  expect((notify.error as Refused).call).toEqual({ kind: "write", method: "notify" });
});

test("withArchived and onlyArchived hand back guarded handles", async () => {
  const ro = db.use(guarded(readOnly));
  expect((await ro.nodes.withArchived().find({ limit: 10 })).length).toBeGreaterThan(0);
  const out = await refused(() => ro.nodes.onlyArchived().restore({ where: { id: NODE } }));
  expect(out.error).toBeInstanceOf(Refused);
  expect(out.sent).toBe(0);
});

test("a preset chain hands back a guarded handle", async () => {
  const ro = db.use(guarded(readOnly));
  expect(await ro.nodes.called("root").find({ limit: 5 })).toHaveLength(1);
  const out = await refused(() =>
    ro.nodes.called("root").update({ where: { id: NODE }, set: { name: "q" } }),
  );
  expect(out.error).toBeInstanceOf(Refused);
  expect(out.sent).toBe(0);
});

test("table(name) hands back a guarded handle", async () => {
  const out = await refused(() =>
    db
      .use(guarded(readOnly))
      .table("nodes")
      .insert({ id: u(20), parentId: null, name: "n" }),
  );
  expect(out.error).toBeInstanceOf(Refused);
});

test("watch is refused before it listens, with a synchronous throw", () => {
  const seen: Call[] = [];
  const ro = db.use(
    guarded((call) => {
      seen.push(call);
      throw new Refused(call);
    }),
  );
  expect(() => ro.cards.watch(() => undefined)).toThrow(Refused);
  expect(() => listen(ro, "chan", () => undefined)).toThrow(Refused);
  expect(seen).toEqual([
    { kind: "read", method: "watch", table: "cards" },
    { kind: "read", method: "watch" },
  ]);
});

test("until is a rejected promise", async () => {
  const calls: Call[] = [];
  const spy = db.use(
    guarded((call) => {
      calls.push(call);
      throw new Refused(call);
    }),
  );
  expect(
    await rejection(spy.cards.until({ query: { where: { id: NODE } }, timeout: 100 })),
  ).toBeInstanceOf(Refused);
  expect(calls).toEqual([{ kind: "read", method: "until", table: "cards" }]);
});

// --- dry run ---------------------------------------------------------------

test("a dry run lets reads through", async () => {
  const flow = db.use(guarded(dryRun));
  expect(await flow.nodes.count()).toBeGreaterThan(0);
});

test("a dry run throws DryRun with the table and method on the first write", async () => {
  const flow = db.use(guarded(dryRun));
  const out = await refused(() => flow.nodes.insert({ id: u(15), parentId: null, name: "n" }));
  expect(out.error).toBeInstanceOf(DryRun);
  expect(out.error).toMatchObject({ table: "nodes", method: "insert" });
  expect(out.sent).toBe(0);
});

test("a dry run inside tx() leaves the database unchanged", async () => {
  const flow = db.use(guarded(dryRun));
  const error = await rejection(
    flow.tx(async (t) => {
      const before = await t.nodes.count();
      await t.nodes.update({ where: { id: NODE }, set: { name: "dry" } });
      return before;
    }),
  );
  expect(error).toBeInstanceOf(DryRun);
  expect((await db.nodes.one({ where: { id: NODE } }))?.name).toBe("root");
});

test("a dry run stops a stored procedure call, which can write", async () => {
  const flow = db.use(guarded(dryRun));
  const slot = (flow as unknown as Record<symbol, (...args: unknown[]) => Promise<unknown>>)[
    Symbol.for("okm.procedure")
  ];
  const out = await refused(() => slot!({}, {}, undefined));
  expect(out.error).toBeInstanceOf(DryRun);
  expect(out.error).toMatchObject({ method: "procedure" });
  expect(out.sent).toBe(0);
});

// --- no raw SQL ------------------------------------------------------------

test("typed raw is refused in a flow, and nothing is sent", async () => {
  const flow = db.use(guarded(noRaw));
  const out = await refused(() =>
    (raw as (...a: unknown[]) => Promise<unknown>)(flow, "select 1 as n", []),
  );
  expect(out.error).toBeInstanceOf(Refused);
  expect((out.error as Refused).call).toEqual({ kind: "raw", method: "raw" });
  expect(out.sent).toBe(0);
});

test("typed raw on a client that was not guarded still runs", async () => {
  const rows = await (raw as (...a: unknown[]) => Promise<unknown>)(db, "select 1 as n", []);
  expect(rows).toEqual([{ n: 1 }]);
});

test("class raw on a table handle is refused in a flow, and names the table", async () => {
  class Cell {
    n = 0;
  }
  const flow = db.use(guarded(noRaw));
  const out = await refused(() => raw(flow.nodes, Cell, "read", fragment`select 1 as n`));
  expect(out.error).toBeInstanceOf(Refused);
  expect((out.error as Refused).call).toEqual({ kind: "raw", method: "raw", table: "nodes" });
  expect(out.sent).toBe(0);
});

test("trusted() on a guarded client keeps the guard", async () => {
  const flow = trusted(db.use(guarded(noRaw)), "reason");
  const out = await refused(() =>
    (raw as (...a: unknown[]) => Promise<unknown>)(flow, "select 1 as n", []),
  );
  expect(out.error).toBeInstanceOf(Refused);
});

test("a flow that bans raw still reads and writes through the typed API", async () => {
  const flow = db.use(guarded(noRaw));
  await flow.nodes.insert({ id: u(16), parentId: null, name: "n" });
  expect(await flow.nodes.exists({ where: { id: u(16) } })).toBe(true);
  await flow.nodes.delete({ where: { id: u(16) } });
});

// --- composition -----------------------------------------------------------

test("guarded() on a guarded client applies both, outer first", async () => {
  const order: string[] = [];
  const outer = db.use(
    guarded((call) => {
      order.push(`outer ${call.method}`);
    }),
  );
  const both = outer.use(
    guarded((call) => {
      order.push(`inner ${call.method}`);
      if (call.kind !== "read") throw new Refused(call);
    }),
  );
  await both.nodes.count();
  expect(
    await rejection(both.nodes.insert({ id: u(17), parentId: null, name: "n" })),
  ).toBeInstanceOf(Refused);
  expect(order).toEqual(["outer count", "inner count", "outer insert", "inner insert"]);
});

test("a client guarded after for() and one guarded before it both refuse", async () => {
  const tenant = { tenantId: TENANT_A };
  const before = tenantDb.for(tenant);
  expect(
    await rejection(before.use(guarded(readOnly)).rooms.insert({ id: u(40), name: "n" } as never)),
  ).toBeInstanceOf(Refused);
  const after = tenantDb.use(guarded(readOnly));
  expect(
    await rejection(after.for(tenant).rooms.insert({ id: u(41), name: "n" } as never)),
  ).toBeInstanceOf(Refused);
  expect(
    await rejection(after.unscoped("audit").rooms.delete({ where: { id: u(41) } })),
  ).toBeInstanceOf(Refused);
  expect(
    await rejection(after.for(tenant).rooms.update({ where: { id: u(41) }, set: { name: "q" } })),
  ).toBeInstanceOf(Refused);
});

test("a batch of operations a guard refused reports the guard's error, not OKM1121", async () => {
  const noNodes = db.use(
    guarded((call) => {
      if (call.table === "nodes" && call.kind === "write") throw new Refused(call);
    }),
  );
  const out = await refused(() => noNodes.batch([noNodes.nodes.delete({ where: { id: NODE } })]));
  expect(out.error).toBeInstanceOf(Refused);
  expect(out.sent).toBe(0);
});

test("a guarded batch refuses an operation made on a client without the guard", async () => {
  const lax = db.use(guarded(() => undefined));
  const out = await refused(() => lax.batch([db.nodes.delete({ where: { id: NODE } })]));
  expect(out.error).toBeInstanceOf(OkmError);
  expect((out.error as OkmError).code).toBe("OKM1121");
  expect((out.error as OkmError).message).toContain("guard");
  expect(out.sent).toBe(0);
  expect(await db.nodes.exists({ where: { id: NODE } })).toBe(true);
});

test("a guard that returns a promise is refused: a late throw would not stop the call", async () => {
  const slow = db.use(guarded((() => Promise.resolve()) as unknown as CallGuard));
  const out = await refused(() => slow.nodes.count());
  expect(out.error).toBeInstanceOf(OkmError);
  expect((out.error as OkmError).code).toBe("OKM1121");
  expect(out.sent).toBe(0);
});

test("guarded() needs a function", () => {
  expect(() => db.use(guarded(undefined as never))).toThrow(OkmError);
});

// --- interleave: a refusal while another call is in flight ------------------

/** Statements wait here while it is set. `release` lets them go. */
let hold: Promise<void> | undefined;

/** A pool whose statements wait for `hold`, so a call stays in flight while another is refused. */
function held(inner: DriverPool): DriverPool {
  const wait = async <T>(run: () => T): Promise<T> => {
    await hold;
    return run();
  };
  return new Proxy(inner, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if ((key === "execute" || key === "batch") && typeof value === "function") {
        return (...args: unknown[]) =>
          wait(() => (value as (...a: unknown[]) => unknown).apply(target, args));
      }
      if (key === "reserve" && typeof value === "function") {
        return async () => {
          const conn = await (value as () => Promise<Record<string, unknown>>).call(target);
          return new Proxy(conn, {
            get(c, k) {
              const member = Reflect.get(c, k) as unknown;
              if ((k === "execute" || k === "batch") && typeof member === "function") {
                return (...args: unknown[]) =>
                  wait(() => (member as (...a: unknown[]) => unknown).apply(c, args));
              }
              return typeof member === "function" ? member.bind(c) : member;
            },
          });
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Holds statements until the returned function runs. */
function closeGate(): () => void {
  let open!: () => void;
  hold = new Promise<void>((resolve) => {
    open = () => {
      hold = undefined;
      resolve();
    };
  });
  return open;
}

test("a refused call while another call is in flight settles on its own and leaves the pool usable", async () => {
  const gated = await connect(held(pool), { schema: app });
  await gated.connected;
  const ro = gated.use(guarded(readOnly));
  const open = closeGate();
  let settled = false;
  const inFlight = ro.nodes.count().then((n) => {
    settled = true;
    return n;
  });
  const error = await rejection(ro.nodes.insert({ id: u(40), parentId: null, name: "n" }));
  expect(error).toBeInstanceOf(Refused);
  expect(settled).toBe(false);
  open();
  expect(await inFlight).toBeGreaterThan(0);
  expect(await ro.nodes.count()).toBeGreaterThan(0);
  expect(await db.nodes.exists({ where: { id: u(40) } })).toBe(false);
  await gated.nodes.insert({ id: u(41), parentId: null, name: "n" });
  await gated.nodes.delete({ where: { id: u(41) } });
});

test("a refused call inside tx() while a read is in flight does not poison the transaction", async () => {
  const gated = await connect(held(pool), { schema: app });
  await gated.connected;
  const noDelete = gated.use(
    guarded((call) => {
      if (call.method === "delete") throw new Refused(call);
    }),
  );
  const total = await noDelete.tx(async (t) => {
    await t.nodes.update({ where: { id: CHILD }, set: { name: "tx-leaf" } });
    const open = closeGate();
    let settled = false;
    const inFlight = t.nodes.count().then((n) => {
      settled = true;
      return n;
    });
    const error = await rejection(t.nodes.delete({ where: { id: CHILD } }));
    expect(error).toBeInstanceOf(Refused);
    expect(settled).toBe(false);
    open();
    const n = await inFlight;
    expect((await t.nodes.one({ where: { id: CHILD } }))?.name).toBe("tx-leaf");
    return n;
  });
  expect(total).toBeGreaterThan(0);
  expect((await db.nodes.one({ where: { id: CHILD } }))?.name).toBe("tx-leaf");
  await gated.nodes.update({ where: { id: CHILD }, set: { name: "leaf" } });
  expect(await noDelete.nodes.count()).toBeGreaterThan(0);
});

// --- controls: what the guard must not change --------------------------------

test("a client that was never guarded behaves as before", async () => {
  await db.nodes.insert({ id: u(18), parentId: null, name: "n" });
  expect(await db.nodes.exists({ where: { id: u(18) } })).toBe(true);
  await db.nodes.delete({ where: { id: u(18) } });
});

test("guarding a client does not guard the client it came from", async () => {
  db.use(guarded(readOnly));
  await db.nodes.insert({ id: u(19), parentId: null, name: "n" });
  await db.nodes.delete({ where: { id: u(19) } });
});
