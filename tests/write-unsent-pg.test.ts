/**
 * A write that fails before its statement can have left the process is not OKM1402.
 *
 * OKM1402 is for a statement that may have run. The runtime marks every failure
 * of a single autocommit write, and `isUnsent()` takes back the ones that
 * happened before the wire: a refused or unresolvable host, a connect that hung,
 * a pool that was already closed. Each case below is the real error of each
 * driver. The startup check passes first, then the pool the client runs a write
 * on is swapped for one that fails the way the case says, so the write reaches
 * `pool.execute` and the marker, which a failed startup check never does.
 *
 * Also here: a server that goes away after startup (a real relay, closed), an
 * authentication failure, and a pool acquire timeout, none of which is OKM1402.
 */

import { POOL_SEARCH_PATH, stampSearchPath } from "../src/adapters/pg/search-path.js";
import net from "node:net";

import { expect } from "bun:test";

import { open as openBun } from "../src/adapters/pg/bunsql.js";
import { open as openPg } from "../src/adapters/pg/nodepostgres.js";
import { open as openPostgresjs } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { startCutProxy } from "../packages/harness/src/proxy.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const orders = table("unsent_orders", {
  id: t.text().primaryKey(),
  total: t.integer(),
});
const app = schema({ casing: "snake", tables: [orders] });
const gate = await loadPostgresGate();

/** One DNS label over the 63-character limit: no resolver is asked, so none can answer it. */
const overLongLabel = `${"a".repeat(64)}.example`;

type Config = { readonly url: string; readonly searchPath?: string; readonly max: number };

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (
    config: Config & { readonly timeouts?: { readonly acquire?: number } },
  ) => DriverPool;
  readonly connect: (
    target: DriverPool,
    options: { readonly schema: typeof app; readonly timeouts: { readonly acquire: number } },
  ) => { readonly connected: Promise<unknown>; close(): Promise<unknown> };
  /** Bun.sql has no pool acquire deadline, and its connect timeout is its own kind (not `unavailable`). */
  readonly bun: boolean;
}[] = [
  { name: "postgres.js", open: (c) => openPostgresjs(c), connect, bun: false },
  { name: "node-postgres", open: (c) => openPg(c), connect: connectPg, bun: false },
  { name: "bun.sql", open: (c) => openBun(c), connect: connectBun, bun: true },
];

type Db = {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Db) => Promise<R>): Promise<R>;
  readonly unsent_orders: {
    insert(row: { id: string; total: number }): PromiseLike<unknown>;
  };
};

function urlWith(change: (url: URL) => void): string {
  const url = new URL(primaryUrl());
  change(url);
  return url.toString();
}

async function failure(run: () => PromiseLike<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the call to fail");
}

async function count(sql: { unsafe(text: string): PromiseLike<unknown> }, name: string) {
  const rows = (await sql.unsafe(`select count(*)::int as n from ${name}.unsent_orders`)) as {
    n: number;
  }[];
  return rows[0]?.n;
}

/** A client whose pool runs on `good` until `swap` hands every later statement to another pool. */
function swappable(good: DriverPool): {
  readonly db: Db;
  readonly swap: (bad: DriverPool) => void;
} {
  let current = good;
  const wrapper: DriverPool = {
    capabilities: good.capabilities,
    execute: (text, params, options) => current.execute(text, params, options),
    batch: (statements, options) => current.batch(statements, options),
    stats: () => good.stats(),
    close: () => good.close(),
  };
  stampSearchPath(
    wrapper,
    (good as { [key: symbol]: unknown })[POOL_SEARCH_PATH] as string | undefined,
  );
  const db = connect(wrapper, { schema: app }) as unknown as Db;
  return {
    db,
    swap: (bad) => {
      current = bad;
    },
  };
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: a write that fails before the wire stays retryable unavailable, never OKM1402`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const good = driver.open({ url: primaryUrl(), searchPath: name, max: 1 });
        const { db, swap } = swappable(good);
        const cases: readonly {
          readonly label: string;
          readonly bad: () => DriverPool;
        }[] = [
          {
            label: "connection refused",
            bad: () => driver.open({ url: urlWith((u) => (u.port = "1")), max: 1 }),
          },
          {
            // A 64-character label is refused by the local resolver call before any query is
            // sent, so a resolver that answers every unknown name (a sandbox, a captive
            // network) cannot turn this into a connect.
            label: "DNS failure",
            bad: () => driver.open({ url: urlWith((u) => (u.hostname = overLongLabel)), max: 1 }),
          },
          {
            label: "a pool that was closed behind the client",
            bad: () => {
              const closed = driver.open({ url: primaryUrl(), searchPath: name, max: 1 });
              void closed.close();
              return closed;
            },
          },
        ];
        try {
          await db.connected;
          for (const item of cases) {
            swap(item.bad());
            const error = await failure(() =>
              db.unsent_orders.insert({ id: item.label, total: 1 }),
            );
            expect([item.label, error.code, error.kind, error.retryable]).toEqual([
              item.label,
              "unavailable",
              "unavailable",
              true,
            ]);
          }
          expect(await count(sql, name)).toBe(0);
        } finally {
          swap(good);
          await db.close().catch(() => undefined);
        }
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a connect that hangs before the wire is not OKM1402`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        // A server that accepts the socket and never answers.
        const hole = net.createServer((socket) => socket.on("error", () => undefined));
        await new Promise<void>((resolve) => hole.listen(0, "127.0.0.1", resolve));
        const port = (hole.address() as net.AddressInfo).port;
        const good = driver.open({ url: primaryUrl(), searchPath: name, max: 1 });
        const { db, swap } = swappable(good);
        try {
          await db.connected;
          swap(
            driver.open({
              url: urlWith((u) => {
                u.hostname = "127.0.0.1";
                u.port = String(port);
              }),
              max: 1,
              timeouts: { acquire: 700 },
            }),
          );
          const error = await failure(() => db.unsent_orders.insert({ id: "hang", total: 1 }));
          expect(error.code).not.toBe("OKM1402");
          expect(error.kind).not.toBe("outcome_unknown");
          if (!driver.bun) {
            expect([error.code, error.kind, error.retryable]).toEqual([
              "unavailable",
              "unavailable",
              true,
            ]);
          }
          expect(await count(sql, name)).toBe(0);
        } finally {
          swap(good);
          await db.close().catch(() => undefined);
          hole.close();
        }
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a server that went away after startup, and a refused login, are not OKM1402`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const proxy = await startCutProxy(primaryUrl());
        const direct = driver.open({ url: proxy.url, searchPath: name, max: 1 });
        const { db } = swappable(direct);
        try {
          await db.connected;
          await db.unsent_orders.insert({ id: "warm", total: 0 });
          await proxy.close();
          // Give the pool time to drop the socket that closed: the next connect is refused.
          await new Promise((resolve) => setTimeout(resolve, 400));
          const gone = await failure(() => db.unsent_orders.insert({ id: "gone", total: 1 }));
          expect([gone.code, gone.kind, gone.retryable]).toEqual([
            "unavailable",
            "unavailable",
            true,
          ]);
        } finally {
          await db.close().catch(() => undefined);
        }

        const login = swappable(driver.open({ url: primaryUrl(), searchPath: name, max: 1 }));
        try {
          await login.db.connected;
          login.swap(driver.open({ url: urlWith((u) => (u.password = "wrong")), max: 1 }));
          const refused = await failure(() =>
            login.db.unsent_orders.insert({ id: "pw", total: 1 }),
          );
          expect(refused.code).not.toBe("OKM1402");
          expect(refused.sqlstate).toBe("28P01");
          expect(refused.retryable).toBe(false);
        } finally {
          await login.db.close().catch(() => undefined);
        }
        expect(await count(sql, name)).toBe(1);
      });
    },
    60_000,
  );

  if (!driver.bun) {
    postgresTest(
      gate,
      `${driver.name}: a pool acquire timeout is OKM1846, not OKM1402`,
      async () => {
        await withPostgresSchema(async (sql, name) => {
          for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
          const pool = driver.open({
            url: primaryUrl(),
            searchPath: name,
            max: 1,
            timeouts: { acquire: 300 },
          });
          const db = driver.connect(pool, {
            schema: app,
            timeouts: { acquire: 300 },
          }) as unknown as Db;
          try {
            await db.connected;
            const held = db
              .tx(async (tx) => {
                await tx.unsent_orders.insert({ id: "held", total: 1 });
                await new Promise((resolve) => setTimeout(resolve, 1500));
              })
              .catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, 200));
            const error = await failure(() => db.unsent_orders.insert({ id: "wait", total: 2 }));
            expect(error.code).toBe("OKM1846");
            expect(error.kind).toBe("timeout");
            await held;
            expect(await count(sql, name)).toBe(1);
          } finally {
            await db.close().catch(() => undefined);
          }
        });
      },
      60_000,
    );
  }
}
