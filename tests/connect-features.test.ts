/**
 * Connect and client features are values you import (no database).
 *
 * Each 0.11 spelling is refused with OKM1120 and the fix names the import. A removed method
 * on the client is a plain `TypeError`. A client built with a feature and one built without it do not touch each
 * other, and `db.use(feature)` leaves the client it was called on unchanged.
 */

import { expect, test } from "bun:test";

import { guarded } from "../src/contracts/calls.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { open as openBunNamed } from "../src/adapters/pg/bunsql.js";
import { open as openNodePg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresJs } from "../src/adapters/pg/postgresjs.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectNeon } from "../src/runtime/pg/neon.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgresJs } from "../src/runtime/pg/postgresjs.js";
import { queryObserver, writeObserver } from "../src/runtime/observe.js";

const notes = table("notes", { id: t.identity(), title: t.text() });
const app = schema({ tables: [notes] });
const URL_ = "postgres://okm:okm@127.0.0.1:1/okm";

/** A pool that answers every statement with no rows and counts what reached it. */
function countingPool(): { pool: DriverPool; sent: () => number } {
  let sent = 0;
  const pool = {
    capabilities: { transactions: "interactive", stream: false, listen: false, cancel: false },
    execute: () => {
      sent += 1;
      return Promise.resolve({ rows: [["170000", "PostgreSQL 17"]], count: 1, notices: [] });
    },
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  } as unknown as DriverPool;
  return { pool, sent: () => sent };
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected an OKM1120 refusal");
}

async function asyncRefusal(run: () => unknown): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected an OKM1120 refusal");
}

const drivers = {
  postgresjs: connectPostgresJs,
  pg: connectPg,
  bun: connectBun,
  neon: connectNeon,
  pglite: connectPglite,
} as unknown as Record<string, (target: unknown, options: object) => unknown>;

for (const [name, connect] of Object.entries(drivers)) {
  test(`${name}: a { primary, replicas } object is OKM1120 and names topology`, async () => {
    const error = await asyncRefusal(() =>
      connect({ primary: URL_, replicas: [URL_] }, { schema: app }),
    );
    expect(error.code).toBe("OKM1120");
    expect(error.message).toBe("connect() does not accept a plain object for its target.");
    expect(error.fix.summary).toContain(
      'topology({ primary, replicas }) from "okmodel/pg/topology"',
    );
  });
}

test("routing beside a URL target is OKM1120 and lists what connect takes", () => {
  const error = refusal(() =>
    (drivers["postgresjs"] as Function)(URL_, { schema: app, routing: { probe: "1s" } }),
  );
  expect(error.code).toBe("OKM1120");
  expect(error.message).toBe("connect() does not accept the option `routing`.");
  expect(error.fix.summary).toContain("Accepted options: schema,");
});

test('prepared: "named" is OKM1120 and names okmodel/pg/named', () => {
  const error = refusal(() =>
    (drivers["postgresjs"] as Function)(URL_, { schema: app, prepared: "named" }),
  );
  expect(error.code).toBe("OKM1120");
  expect(error.message).toBe('connect() does not accept `"named"` for the option `prepared`.');
  expect(error.fix.summary).toContain('named() from "okmodel/pg/named"');
});

test("namedMax is OKM1120 and is not a connect option", () => {
  const error = refusal(() =>
    (drivers["postgresjs"] as Function)(URL_, { schema: app, namedMax: 2 }),
  );
  expect(error.code).toBe("OKM1120");
  expect(error.message).toBe("connect() does not accept the option `namedMax`.");
});

for (const [name, open] of Object.entries({
  postgresjs: openPostgresJs,
  pg: openNodePg,
  bun: openBunNamed,
}) as [string, (config: object) => unknown][]) {
  test(`${name}: open({ prepared: "named" }) is OKM1120`, () => {
    expect(refusal(() => open({ url: URL_, prepared: "named" })).code).toBe("OKM1120");
  });
}

test("db.guarded and db.watch are not methods, so a call is a TypeError", () => {
  const { pool } = countingPool();
  const db = connectPostgresJs(pool, { schema: app }) as unknown as Record<string, unknown>;
  expect(db.guarded).toBeUndefined();
  expect(db.watch).toBeUndefined();
  expect(() => (db.guarded as () => void)()).toThrow(TypeError);
});

test("a plain function as onWrite is OKM1120 and names writeObserver", () => {
  const { pool } = countingPool();
  const error = refusal(() =>
    connectPostgresJs(pool, { schema: app, onWrite: (() => undefined) as never }),
  );
  expect(error.code).toBe("OKM1120");
  expect(error.message).toBe("connect() does not accept a function for the option `onWrite`.");
  expect(error.fix.summary).toContain('writeObserver() from "okmodel/observe"');
});

test("a plain function as onQuery is OKM1120 and names queryObserver", () => {
  const { pool } = countingPool();
  const error = refusal(() =>
    connectPostgresJs(pool, { schema: app, onQuery: (() => undefined) as never }),
  );
  expect(error.code).toBe("OKM1120");
  expect(error.message).toBe("connect() does not accept a function for the option `onQuery`.");
  expect(error.fix.summary).toContain('queryObserver() from "okmodel/observe"');
});

test("the observer values the helpers return are accepted", () => {
  const { pool } = countingPool();
  const db = connectPostgresJs(pool, {
    schema: app,
    onWrite: writeObserver({ onEvent: () => undefined }),
    onQuery: queryObserver({ query: () => undefined }),
  });
  expect(typeof db.notes.find).toBe("function");
});

test("db.use(guarded(fn)) leaves the client it was called on unchanged", async () => {
  const { pool, sent } = countingPool();
  const db = connectPostgresJs(pool, { schema: app });
  await db.connected;
  const before = sent();
  const readOnly = db.use(
    guarded((call) => {
      if (call.kind !== "read") throw new Error("read-only");
    }),
  );
  expect(readOnly).not.toBe(db);
  const refused = await Promise.resolve(readOnly.notes.insert({ title: "x" })).catch(
    (e: unknown) => e,
  );
  expect((refused as Error).message).toBe("read-only");
  expect(sent()).toBe(before);
  await db.notes.insert({ title: "x" });
  expect(sent()).toBeGreaterThan(before);
});

test("two clients in one process, one guarded and one not, do not affect each other", async () => {
  const one = countingPool();
  const two = countingPool();
  const guardedDb = connectPostgresJs(one.pool, { schema: app }).use(
    guarded(() => {
      throw new Error("closed");
    }),
  );
  const plainDb = connectPostgresJs(two.pool, { schema: app });
  await plainDb.connected;
  const before = two.sent();
  const closed = await Promise.resolve(guardedDb.notes.find({ limit: 1 })).catch((e: unknown) => e);
  expect((closed as Error).message).toBe("closed");
  await plainDb.notes.find({ limit: 1 });
  expect(two.sent()).toBeGreaterThan(before);
  await guardedDb.close?.();
});
