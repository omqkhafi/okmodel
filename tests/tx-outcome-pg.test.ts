/**
 * `tx({ onLostCommit: LostCommit.resolve })` against a real server, with a relay that breaks one COMMIT.
 *
 * The three drivers that can lose a connection (postgres.js, node-postgres, Bun.sql) each get the
 * same cases: the COMMIT lands and the answer is lost (resolves), the COMMIT never lands (throws
 * the lost connection, not OKM1401), the COMMIT is held (OKM1401 after the bounded check), the
 * check connection is refused (OKM1403), a read-only transaction asks nothing, a COMMIT the server
 * refuses is never a lost one, and the one extra round trip is only paid under the option.
 */

import { LostCommit } from "../src/runtime/tx-outcome.js";
import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPostgresjs } from "../src/runtime/pg/postgresjs.js";
import { PROBE_ATTEMPTS, PROBE_GAP_MS, PROBE_TOTAL_MS } from "../src/runtime/tx-probe.js";
import type { ConnectOptions, TransactionEvent } from "../src/runtime/types.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { startCountProxy } from "../packages/harness/src/proxy.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { startFaultProxy, type FaultProxy } from "./helpers/fault-proxy.js";

const orders = table("outcome_orders", {
  id: t.text().primaryKey(),
  total: t.integer(),
});
const app = schema({ casing: "snake", tables: [orders] });
const gate = await loadPostgresGate();

type Tx = {
  readonly outcome_orders: {
    insert(row: { id: string; total: number }): PromiseLike<unknown>;
    find(options: { limit: number }): PromiseLike<unknown>;
  };
  afterCommit(callback: () => void): void;
};

type TxOptions = {
  readonly onLostCommit?: import("../src/runtime/tx-outcome.js").LostCommitMode;
  readonly retry?: number;
  readonly signal?: AbortSignal;
  readonly timeout?: number;
};

type Db = Tx & {
  readonly connected: Promise<unknown>;
  close(): Promise<void>;
  tx<R>(run: (tx: Tx) => Promise<R>): Promise<R>;
  tx<R>(options: TxOptions, run: (tx: Tx) => Promise<R>): Promise<R>;
};

/** `tx(db, options, run)`: the options go first. */
function tx<R>(db: Db, run: (tx: Tx) => Promise<R>, options?: TxOptions): Promise<R> {
  return options === undefined ? db.tx(run) : db.tx(options, run);
}

type Extra = Pick<ConnectOptions<typeof app>, "observe" | "tx">;

const DRIVERS: readonly {
  readonly name: string;
  readonly open: (url: string, searchPath: string, extra: Extra) => Db;
}[] = [
  {
    name: "postgres.js",
    open: (url, searchPath, extra) =>
      connectPostgresjs(url, { schema: app, searchPath, max: 2, ...extra }) as unknown as Db,
  },
  {
    name: "node-postgres",
    open: (url, searchPath, extra) =>
      connectPg(url, { schema: app, searchPath, max: 2, ...extra }) as unknown as Db,
  },
  {
    name: "bun.sql",
    open: (url, searchPath, extra) =>
      connectBun(url, { schema: app, searchPath, max: 2, ...extra }) as unknown as Db,
  },
];

type Admin = { unsafe(text: string): PromiseLike<unknown> };

async function failure(run: () => PromiseLike<unknown>): Promise<OkmError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the call to fail");
}

async function present(sql: Admin, name: string, id: string): Promise<boolean> {
  const rows = (await sql.unsafe(
    `select count(*)::int as n from ${name}.outcome_orders where id = '${id}'`,
  )) as { n: number }[];
  return rows[0]?.n === 1;
}

/** Events a `hookm.onTransaction` heard, as `phase` or `phase:resolved`. */
function listener(): { readonly seen: string[]; readonly observe: NonNullable<Extra["observe"]> } {
  const seen: string[] = [];
  return {
    seen,
    observe: [
      {
        onTransaction(event: TransactionEvent) {
          if (event.depth === 0) {
            seen.push(
              event.resolved === undefined ? event.phase : `${event.phase}:${event.resolved}`,
            );
          }
        },
      },
    ],
  };
}

/**
 * Runs `body` against a fresh schema and a relay, with a client opened through the relay.
 *
 * The client has written one row and holds both of its connections before a case arms the relay.
 */
async function withRelay(
  driver: (typeof DRIVERS)[number],
  extra: Extra,
  body: (ctx: {
    readonly db: Db;
    readonly sql: Admin;
    readonly name: string;
    readonly proxy: FaultProxy;
  }) => Promise<void>,
): Promise<void> {
  await withPostgresSchema(async (sql, name) => {
    for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
    const proxy = await startFaultProxy(primaryUrl());
    const db = driver.open(proxy.url, name, extra);
    try {
      await db.connected;
      await db.outcome_orders.insert({ id: "seed", total: 0 });
      // Both pool connections are open before a case counts the connections a check opens.
      const apart = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));
      await Promise.all([
        tx(db, async (inner) => {
          await inner.outcome_orders.find({ limit: 1 });
          await apart();
        }),
        tx(db, async (inner) => {
          await inner.outcome_orders.find({ limit: 1 });
          await apart();
        }),
      ]);
      await body({ db, sql, name, proxy });
    } finally {
      proxy.release();
      await db.close().catch(() => undefined);
      await proxy.close();
    }
  });
}

for (const driver of DRIVERS) {
  postgresTest(
    gate,
    `${driver.name}: a COMMIT that landed and lost its answer resolves with the callback's result`,
    async () => {
      const heard = listener();
      await withRelay(driver, { observe: heard.observe }, async ({ db, sql, name, proxy }) => {
        heard.seen.length = 0;
        let afterCommit = 0;
        const before = proxy.connections();
        proxy.arm("after");
        const result = await tx(
          db,
          async (tx) => {
            await tx.outcome_orders.insert({ id: "landed", total: 1 });
            tx.afterCommit(() => {
              afterCommit += 1;
            });
            return "the result";
          },
          { onLostCommit: LostCommit.resolve },
        );
        expect(result).toBe("the result");
        expect(await present(sql, name, "landed"), "the row is there").toBe(true);
        // One question, on one connection of its own.
        expect(proxy.probes()).toBe(1);
        expect(proxy.connections() - before).toBe(1);
        expect(afterCommit).toBe(1);
        expect(heard.seen).toEqual(["start", "commit:committed"]);
        // The pool replaced the dead connection.
        await db.outcome_orders.insert({ id: "later", total: 2 });
        expect(await present(sql, name, "later")).toBe(true);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a COMMIT that never reached the server throws the lost connection, not OKM1401`,
    async () => {
      const heard = listener();
      await withRelay(driver, { observe: heard.observe }, async ({ db, sql, name, proxy }) => {
        heard.seen.length = 0;
        let ran = 0;
        proxy.arm("before");
        const error = await failure(() =>
          tx(
            db,
            async (tx) => {
              ran += 1;
              await tx.outcome_orders.insert({ id: "gone", total: 1 });
            },
            { onLostCommit: LostCommit.resolve, retry: 3 },
          ),
        );
        expect(error.code).not.toBe("OKM1401");
        expect(error.code).not.toBe("OKM1403");
        expect(error.kind).toBe("unavailable");
        expect(ran, "the callback is not run again").toBe(1);
        expect(await present(sql, name, "gone")).toBe(false);
        expect(proxy.probes()).toBeGreaterThanOrEqual(1);
        expect(proxy.probes()).toBeLessThanOrEqual(PROBE_ATTEMPTS);
        expect(heard.seen).toEqual(["start", "rolled_back:rolled_back"]);
        await db.outcome_orders.insert({ id: "later", total: 2 });
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a COMMIT still in progress stays OKM1401 after the bounded check`,
    async () => {
      const heard = listener();
      await withRelay(driver, { observe: heard.observe }, async ({ db, sql, name, proxy }) => {
        heard.seen.length = 0;
        let ran = 0;
        proxy.arm("hold");
        const started = Date.now();
        const error = await failure(() =>
          tx(
            db,
            async (tx) => {
              ran += 1;
              await tx.outcome_orders.insert({ id: "held", total: 1 });
            },
            { onLostCommit: LostCommit.resolve, retry: 3 },
          ),
        );
        const took = Date.now() - started;
        expect(error.code).toBe("OKM1401");
        expect(error.kind).toBe("outcome_unknown");
        expect(error.retryable).toBe(false);
        expect(error.message).toContain("asked");
        expect(ran, "outcome_unknown is never retried").toBe(1);
        // Three questions, 200 ms apart, inside two seconds.
        expect(proxy.probes()).toBe(PROBE_ATTEMPTS);
        expect(took).toBeGreaterThanOrEqual((PROBE_ATTEMPTS - 1) * PROBE_GAP_MS - 20);
        expect(took).toBeLessThan(PROBE_TOTAL_MS + 1_000);
        // An unknown outcome tells the hook nothing it could get wrong.
        expect(heard.seen).toEqual(["start"]);
        expect(await present(sql, name, "held")).toBe(false);
        // Nothing asks again once the call has returned.
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(proxy.probes()).toBe(PROBE_ATTEMPTS);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a check connection that cannot connect is OKM1403 and the write may have landed`,
    async () => {
      await withRelay(driver, {}, async ({ db, sql, name, proxy }) => {
        const before = proxy.connections();
        proxy.arm("after", { refuseAfter: true });
        const started = Date.now();
        const error = await failure(() =>
          tx(
            db,
            async (tx) => {
              await tx.outcome_orders.insert({ id: "unseen", total: 1 });
            },
            { onLostCommit: LostCommit.resolve },
          ),
        );
        const took = Date.now() - started;
        expect(error.code).toBe("OKM1403");
        expect(error.kind).toBe("outcome_unknown");
        expect(error.retryable).toBe(false);
        expect(error.cause).toBeDefined();
        expect(proxy.probes(), "no question got through").toBe(0);
        // A driver may try a refused connection more than once inside one check.
        expect(proxy.connections() - before).toBeGreaterThanOrEqual(PROBE_ATTEMPTS);
        expect(took).toBeLessThan(PROBE_TOTAL_MS + 1_000);
        // The commit had landed: that is why an unknown outcome is never retried.
        expect(await present(sql, name, "unseen")).toBe(true);
        proxy.allow();
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a transaction that wrote nothing asks no question`,
    async () => {
      await withRelay(driver, {}, async ({ db, proxy }) => {
        const before = proxy.connections();
        proxy.arm("after");
        const error = await failure(() =>
          tx(
            db,
            async (tx) => {
              await tx.outcome_orders.find({ limit: 1 });
            },
            { onLostCommit: LostCommit.resolve },
          ),
        );
        expect(error.code).toBe("OKM1401");
        expect(proxy.probes()).toBe(0);
        expect(proxy.connections() - before, "no connection of its own").toBe(0);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a COMMIT the server refuses is that error, and nothing is asked`,
    async () => {
      await withRelay(driver, {}, async ({ db, sql, name, proxy }) => {
        await sql.unsafe(
          `alter table ${name}.outcome_orders add constraint outcome_total_unique unique (total) deferrable initially deferred`,
        );
        const before = proxy.connections();
        const error = await failure(() =>
          tx(
            db,
            async (tx) => {
              await tx.outcome_orders.insert({ id: "x", total: 5 });
              await tx.outcome_orders.insert({ id: "y", total: 5 });
            },
            { onLostCommit: LostCommit.resolve },
          ),
        );
        expect(error.kind).toBe("unique");
        expect(proxy.probes()).toBe(0);
        expect(proxy.connections() - before).toBe(0);
        expect(await present(sql, name, "x")).toBe(false);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: connect({ tx }) sets the default and a call's own outcome replaces it`,
    async () => {
      await withRelay(
        driver,
        { tx: { onLostCommit: LostCommit.resolve } },
        async ({ db, sql, name, proxy }) => {
          proxy.arm("after");
          await tx(db, async (tx) => {
            await tx.outcome_orders.insert({ id: "default", total: 1 });
          });
          expect(await present(sql, name, "default")).toBe(true);
          expect(proxy.probes()).toBe(1);

          proxy.arm("after");
          const error = await failure(() =>
            tx(
              db,
              async (tx) => {
                await tx.outcome_orders.insert({ id: "opted-out", total: 2 });
              },
              { onLostCommit: LostCommit.unknown },
            ),
          );
          expect(error.code).toBe("OKM1401");
          expect(proxy.probes(), "the opted-out call asked nothing").toBe(1);
        },
      );
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: without the option a lost COMMIT is OKM1401 and no question is asked`,
    async () => {
      await withRelay(driver, {}, async ({ db, proxy }) => {
        const before = proxy.connections();
        proxy.arm("after");
        const error = await failure(() =>
          tx(db, async (tx) => {
            await tx.outcome_orders.insert({ id: "plain", total: 1 });
          }),
        );
        expect(error.code).toBe("OKM1401");
        expect(error.kind).toBe("outcome_unknown");
        expect(proxy.probes()).toBe(0);
        expect(proxy.connections() - before).toBe(0);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: the application goes on while the check runs, and a stopped call is never answered late`,
    async () => {
      await withRelay(driver, {}, async ({ db, sql, name, proxy }) => {
        proxy.arm("hold");
        const stop = new AbortController();
        const first = failure(() =>
          tx(
            db,
            async (tx) => {
              await tx.outcome_orders.insert({ id: "slow", total: 1 });
            },
            { onLostCommit: LostCommit.resolve, signal: stop.signal },
          ),
        );
        // While the first call is asking, the same client commits another transaction.
        await new Promise((resolve) => setTimeout(resolve, 100));
        await tx(
          db,
          async (tx) => {
            await tx.outcome_orders.insert({ id: "meanwhile", total: 2 });
          },
          { onLostCommit: LostCommit.resolve },
        );
        stop.abort();
        const error = await first;
        // A call the caller stopped is not "cancelled": the COMMIT may have landed.
        expect(error.code).toBe("OKM1401");
        expect(error.kind).toBe("outcome_unknown");
        const asked = proxy.probes();
        expect(asked).toBeLessThan(PROBE_ATTEMPTS + 1);
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(proxy.probes(), "nothing asks after the call returned").toBe(asked);
        expect(await present(sql, name, "meanwhile")).toBe(true);
        expect(await present(sql, name, "slow")).toBe(false);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: a COMMIT cut the instant it was written is never reported aborted`,
    async () => {
      await withRelay(driver, {}, async ({ db, sql, name, proxy }) => {
        for (let round = 0; round < 8; round += 1) {
          const id = `race-${String(round)}`;
          proxy.arm("now");
          const result = await tx(
            db,
            async (tx) => {
              await tx.outcome_orders.insert({ id, total: round });
              return id;
            },
            { onLostCommit: LostCommit.resolve },
          ).then(
            (value) => ({ value }),
            (error: unknown) => ({ error: error as OkmError }),
          );
          // Committed on the server, so the only answers that are true are "resolved" and "unknown".
          const landed = await present(sql, name, id);
          expect(landed).toBe(true);
          if ("error" in result) expect(result.error.code).toBe("OKM1401");
        }
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${driver.name}: the option costs one round trip in a transaction that wrote, and nothing without it`,
    async () => {
      await withPostgresSchema(async (sql, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await sql.unsafe(statement);
        const counter = await startCountProxy(primaryUrl());
        const db = driver.open(counter.url, name, {});
        try {
          await db.connected;
          const write = (onLostCommit: TxOptions["onLostCommit"], id: string) =>
            tx(
              db,
              async (tx) => {
                await tx.outcome_orders.insert({ id, total: 1 });
              },
              onLostCommit === undefined ? {} : { onLostCommit },
            );
          // Warm the pool, then count a transaction in each mode.
          await write(LostCommit.unknown, "warm");
          counter.mark();
          await write(LostCommit.unknown, "plain");
          const plain = counter.count();
          counter.mark();
          await write(LostCommit.resolve, "resolved");
          const resolved = counter.count();
          expect(resolved.trips - plain.trips).toBe(1);
          expect(plain.statements.some((text) => text.includes("pg_current_xact_id"))).toBe(false);
          expect(resolved.statements.filter((text) => text.includes("pg_current_xact_id"))).toEqual(
            ["select pg_current_xact_id_if_assigned()::text"],
          );
          // The question is its own statement: it is not folded into the COMMIT message.
          expect(
            resolved.statements.some(
              (text) => text.startsWith("COMMIT") && text.includes("pg_current_xact_id"),
            ),
          ).toBe(false);
        } finally {
          await db.close().catch(() => undefined);
          await counter.close();
        }
      });
    },
    60_000,
  );
}
