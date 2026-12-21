/**
 * `watch` wakes by push on every driver that owns the listen socket, and a lost
 * listen connection recovers without losing a change.
 *
 * postgres.js and Bun.sql run each case, node-postgres only the latency. The listen
 * connection goes through a proxy a test can cut, so the app pool stays up while
 * the listen path is down. A wake is read from the table, never from the payload.
 */

import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { openBunListen } from "../src/runtime/listen-bun.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { listen } from "../src/runtime/pg/listen.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { tcpProxy } from "./tcp-proxy.js";
import { watch } from "../src/runtime/pg/watch.js";

const gate = await loadPostgresGate();

const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);
const app = schema({ casing: "snake", tables: [orders] });

type Handle = { readonly state: string; run(): Promise<void>; stop(): Promise<void> };
type Db = {
  orders: {
    insert(row: object): Promise<unknown>;
    watch(handler: () => unknown): Handle;
    watch(options: object, handler: (rows: { id: number }[]) => unknown): Handle;
  };
  readonly connected: Promise<void>;
  tx<T>(fn: (tx: { notify(channel: string): Promise<void> }) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
type Open = (url: string, options: object) => unknown;

const ALL: readonly (readonly [string, Open])[] = [
  ["postgres.js", connect as Open],
  ["pg", connectPg as Open],
  ["bun", connectBun as Open],
];
const RECOVERING = ALL.filter(([name]) => name !== "pg");

/** A database with the `orders` table, the listen path behind a proxy, and a one-connection app pool direct. */
async function withListenProxy(
  open: Open,
  run: (ctx: {
    readonly db: Db;
    readonly admin: ReturnType<typeof openPostgres>;
    readonly proxy: Awaited<ReturnType<typeof tcpProxy>>;
  }) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const admin = openPostgres(database.url);
  const proxy = await tcpProxy(Number(new URL(database.url).port));
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    const db = open(database.url, {
      schema: app,
      // One connection: a watch that held a slot of its own would starve every call below.
      max: 1,
      listen: proxy.through(database.url),
    }) as Db;
    try {
      await run({ db, admin, proxy });
    } finally {
      await db.close();
    }
  } finally {
    await proxy.close();
    await admin.end({ timeout: 5 });
    await database.close();
  }
}

for (const [name, open] of ALL) {
  postgresTest(
    gate,
    `a signal watch and a table watch wake in milliseconds by push (${name})`,
    async () => {
      await withListenProxy(open, async ({ db }) => {
        const woke = { signal: 0, row: 0 };
        const watchSignal = listen(db, "cache:users", () => {
          woke.signal = performance.now();
        });
        const watchTable = db.orders.watch(() => {
          woke.row = performance.now();
        });
        await Promise.all([watchSignal.run(), watchTable.run()]);
        expect(watchSignal.state).toBe("push");
        expect(watchTable.state).toBe("push");
        const signals: number[] = [];
        const commits: number[] = [];
        for (let id = 1; id <= 10; id += 1) {
          const sent = performance.now();
          woke.signal = 0;
          await db.tx((tx) => tx.notify("cache:users"));
          await waitFor(() => woke.signal > 0, 10_000, 1);
          signals.push(woke.signal - sent);
          const inserted = performance.now();
          woke.row = 0;
          await db.orders.insert({ id, status: "open" });
          await waitFor(() => woke.row > 0, 10_000, 1);
          commits.push(woke.row - inserted);
        }
        console.log(
          `watch push latency (${name}, 10 runs): signal median ${median(signals).toFixed(1)} ms, table median ${median(commits).toFixed(1)} ms, slowest ${Math.max(...signals, ...commits).toFixed(1)} ms`,
        );
        // The first wake of each watch pays for a cold path. The rest are warm.
        expect(median(signals)).toBeLessThan(100);
        expect(median(commits)).toBeLessThan(100);
        expect(Math.max(...signals, ...commits)).toBeLessThan(1_000);
        await watchSignal.stop();
        await watchTable.stop();
      });
    },
    30_000,
  );
}

test("a table watch on PGlite wakes by push", async () => {
  const pool = await openPglite();
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await pool.execute(statement);
    const db = (await connectPglite(pool, { schema: app })) as unknown as Db;
    let runs = 0;
    const sub = db.orders.watch(() => {
      runs += 1;
    });
    await sub.run();
    expect(sub.state).toBe("push");
    const before = runs;
    await db.orders.insert({ id: 1, status: "open" });
    // Under the 30 s `maxLag`, so the run is the wake.
    await waitFor(() => runs > before, 5_000, 1);
    await sub.stop();
    await db.close();
  } finally {
    await pool.close();
  }
}, 30_000);

for (const [name, open] of RECOVERING) {
  for (const how of ["cut", "terminate"] as const) {
    postgresTest(
      gate,
      `a listen connection lost by ${how} falls back to poll, recovers, and a change made meanwhile is read (${name})`,
      async () => {
        await withListenProxy(open, async ({ db, admin, proxy }) => {
          const seen: number[][] = [];
          const sub = db.orders.watch(
            { query: { where: { status: "open" }, limit: 10 } },
            (rows) => {
              seen.push(rows.map((row) => row.id));
            },
          );
          await sub.run();
          expect(sub.state).toBe("push");
          expect(seen.at(-1) ?? []).toEqual([]);
          // The listen path stays refused until the change is committed, so the
          // reconnect cannot win the race. The app pool does not use this path.
          proxy.refuse();
          if (how === "cut") proxy.cut();
          else {
            await admin.unsafe(
              "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
            );
          }
          await waitFor(() => sub.state === "poll", 10_000);
          await admin.unsafe("insert into orders (id, status) values (1, 'open')");
          await sleep(300);
          expect(seen.at(-1) ?? []).toEqual([]);
          proxy.allow();
          await waitFor(() => sub.state === "push" && (seen.at(-1) ?? []).includes(1), 20_000);
          // The wake works again, and it is not the 30 s `every` that read the change.
          const sent = performance.now();
          await admin.unsafe("insert into orders (id, status) values (2, 'open')");
          await waitFor(() => (seen.at(-1) ?? []).includes(2), 5_000, 1);
          expect(performance.now() - sent).toBeLessThan(1_000);
          expect(sub.state).toBe("push");
          await sub.stop();
        });
      },
      40_000,
    );
  }
}

postgresTest(
  gate,
  "the Bun listen socket reports a cut once, is silent on a frozen link, and ping catches it",
  async () => {
    const database = await createIsolatedDatabase();
    const proxy = await tcpProxy(Number(new URL(database.url).port));
    const admin = openPostgres(database.url);
    const lost: unknown[] = [];
    const got: string[] = [];
    try {
      const socket = await openBunListen(
        proxy.through(database.url),
        (channel, payload) => {
          got.push(`${channel}:${payload}`);
        },
        (error) => {
          lost.push(error);
        },
      );
      await socket.listen("okm_a");
      await socket.ping(2_000);
      // The last channel of the caller leaves, and the connection stays: the proof
      // channel is still listened, so Bun does not close it on purpose.
      await socket.unlisten("okm_a");
      await socket.ping(2_000);
      await socket.listen("okm_b");
      await admin.unsafe("select pg_notify('okm_a', 'gone'), pg_notify('okm_b', 'kept')");
      await waitFor(() => got.includes("okm_b:kept"), 3_000);
      expect(got).toEqual(["okm_b:kept"]);
      expect(lost).toHaveLength(0);

      proxy.freeze();
      const frozen = await socket.ping(500).then(
        () => "answered",
        (error: unknown) => (error as Error).message,
      );
      expect(frozen).toBe("The listen heartbeat timed out.");
      await sleep(500);
      expect(lost).toHaveLength(0);

      proxy.resume();
      proxy.refuse();
      proxy.cut();
      await waitFor(() => lost.length >= 1, 5_000);
      await sleep(500);
      expect(lost).toHaveLength(1);
      await socket.close();
    } finally {
      await proxy.close();
      await admin.end({ timeout: 5 });
      await database.close();
    }
  },
  30_000,
);

postgresTest(
  gate,
  "a failed Bun listen open rejects and reports no loss",
  async () => {
    const lost: unknown[] = [];
    const refused = await openBunListen(
      "postgres://okm:okm@127.0.0.1:1/okm",
      () => undefined,
      (error) => {
        lost.push(error);
      },
    ).then(
      () => "opened",
      (error: unknown) => (error as Error).message,
    );
    await sleep(300);
    expect(refused).not.toBe("opened");
    expect(lost).toHaveLength(0);
  },
  15_000,
);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

async function waitFor(ready: () => boolean, ms = 3_000, step = 20): Promise<void> {
  const until = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > until) throw new Error("waitFor timed out");
    await sleep(step);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
