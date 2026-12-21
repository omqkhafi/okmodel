/**
 * One teardown of the `watch` hub, in a process of its own.
 *
 * Spawned by `watch-teardown.test.ts`. The warning prints once per process and a
 * live heartbeat keeps a process open, so each scenario needs a process. Arguments:
 * the driver (`postgres.js`, `pg`, `bun`, `PGlite`), the variant, and for `until-proxy` the
 * proxy delay in milliseconds.
 *
 * A hold keeps one step of the connect from answering, the way a slow round trip
 * does. The scenario waits until the hub stands in that step, lets `until` resolve
 * (which tears the hub down), and only then releases the hold. `order` records those
 * three moments. The last line printed is one JSON result. A process that leaked a
 * timer would not end, so the test requires that this one ends by itself.
 */

import net from "node:net";

import { open as openBunPool } from "../src/adapters/pg/bunsql.js";
import { open as openPgPool } from "../src/adapters/pg/nodepostgres.js";
import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { open as openPostgresPool } from "../src/adapters/pg/postgresjs.js";
import type { DriverPool } from "../src/contracts/driver.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import {
  registerListenDriver,
  type ListenNotify,
  type ListenSocket,
} from "../src/runtime/client.js";
import { openBunListen } from "../src/runtime/listen-bun.js";
import { openPgListen } from "../src/runtime/listen-pg.js";
import { openPostgresJsListen } from "../src/runtime/listen-postgresjs.js";
import { connect as connectBun } from "../src/runtime/pg/bun.js";
import { connect as connectPg } from "../src/runtime/pg/pg.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import {
  createIsolatedDatabase,
  openPostgres as openAdmin,
} from "../packages/harness/src/postgres.js";
import { watch } from "../src/runtime/pg/watch.js";

type Driver = "postgres.js" | "pg" | "bun" | "PGlite";
type Variant =
  | "open"
  | "listen"
  | "ping-listen"
  | "ping-wait"
  | "unlisten"
  | "reconnect"
  | "reconnect-timer"
  | "settled"
  | "until-proxy";

const [driver, variant, delayArg] = process.argv.slice(2) as [Driver, Variant, string | undefined];

const orders = table(
  "orders",
  { id: t.integer().primaryKey(), status: t.text() },
  { watch: watch() },
);
const app = schema({ casing: "snake", tables: [orders] });

/** The heartbeat interval in `watch.ts`. No other timer here uses it. */
const HEARTBEAT_MS = 30_000;

/** Longer than the 800 ms delivery self-test, so a late result has landed. */
const SETTLE_MS = 1_500;

const hearts = new Set<unknown>();
let heartsMade = 0;
const nativeSetInterval = globalThis.setInterval;
const nativeClearInterval = globalThis.clearInterval;
globalThis.setInterval = ((handler: () => void, ms?: number) => {
  const id = nativeSetInterval(handler, ms);
  if (ms === HEARTBEAT_MS) {
    hearts.add(id);
    heartsMade += 1;
  }
  return id;
}) as typeof setInterval;
globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
  hearts.delete(id);
  nativeClearInterval(id);
}) as typeof clearInterval;

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(args.map(String).join(" "));
};

const order: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(ready: () => boolean, what: string, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > until) throw new Error(`never reached: ${what}`);
    await sleep(10);
  }
}

type Gate = { readonly opened: Promise<void>; open(): void };

function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** A step that stops answering until `release`. `hit` is what the step awaits. */
type Hold = { readonly reached: Promise<void>; hit(): Promise<void>; release(): void };

function hold(): Hold {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const freed = gate();
  return {
    reached,
    hit: () => {
      reach();
      return freed.opened;
    },
    release: () => {
      freed.open();
    },
  };
}

const none = Promise.resolve();
const isPing = (channel: string): boolean => channel.startsWith("okm_p_");

/** The step each variant holds. `n` counts the sockets the hub opened, from 1. */
type Hooks = {
  open(n: number): Promise<void>;
  listen(n: number, channel: string): Promise<void>;
  notified(n: number, channel: string): Promise<void>;
  unlistened(n: number, channel: string): Promise<void>;
};

const trap = hold();
const hooks: Hooks = {
  open: () => none,
  listen: () => none,
  notified: () => none,
  unlistened: () => none,
};
switch (variant) {
  case "open":
    hooks.open = (n) => (n === 1 ? trap.hit() : none);
    break;
  case "listen":
    hooks.listen = (n, channel) => (n === 1 && !isPing(channel) ? trap.hit() : none);
    break;
  case "ping-listen":
    hooks.listen = (n, channel) => (n === 1 && isPing(channel) ? trap.hit() : none);
    break;
  case "ping-wait":
    hooks.notified = (n, channel) => (n === 1 && isPing(channel) ? trap.hit() : none);
    break;
  case "unlisten":
    hooks.unlistened = (n, channel) => (n === 1 && isPing(channel) ? trap.hit() : none);
    break;
  case "reconnect":
    hooks.listen = (n, channel) => (n === 2 && isPing(channel) ? trap.hit() : none);
    break;
  default:
}

/** The first read of `orders`, which `until` answers from. It waits for the scenario. */
const readGate = gate();
const readsOrders = (text: string): boolean => /from\s+("public"\.)?"?orders"?/i.test(text);

function gatedPool(pool: DriverPool, extra: PropertyDescriptorMap = {}): DriverPool {
  return Object.create(pool, {
    execute: {
      value: async (...args: Parameters<DriverPool["execute"]>) => {
        if (readsOrders(args[0])) await readGate.opened;
        const result = await pool.execute(...args);
        const unlisten = /^UNLISTEN "(.*)"$/.exec(args[0]);
        if (unlisten?.[1] !== undefined) await hooks.unlistened(1, unlisten[1]);
        return result;
      },
    },
    ...extra,
  }) as DriverPool;
}

/** `closed` holds each socket once. A second `close` on one is allowed. */
const counts = { opens: 0, opened: 0, closed: new Set<number>() };

/** Wraps the real listen opener so each step can answer late. The real work still runs. */
function slowOpener(
  open: (
    url: string,
    onNotify: ListenNotify,
    onLost: (error: unknown) => void,
  ) => Promise<ListenSocket>,
): typeof open {
  return async (url, onNotify, onLost) => {
    counts.opens += 1;
    const n = counts.opens;
    const real = await open(
      url,
      (channel, payload) => {
        if (!isPing(channel)) {
          onNotify(channel, payload);
          return;
        }
        void hooks.notified(n, channel).then(() => {
          onNotify(channel, payload);
        });
      },
      onLost,
    );
    counts.opened += 1;
    await hooks.open(n);
    return {
      async listen(channel) {
        await real.listen(channel);
        await hooks.listen(n, channel);
      },
      async unlisten(channel) {
        await real.unlisten(channel);
        await hooks.unlistened(n, channel);
      },
      ping: (timeoutMs) => real.ping(timeoutMs),
      async close() {
        await real.close();
        counts.closed.add(n);
      },
    };
  };
}

type Backends = ReturnType<typeof openAdmin>;

/** The adapter, connect entry, and listen opener of a Postgres driver. `kind` is its push mark. */
function wire(): {
  readonly kind: number;
  readonly connect: typeof connectPostgres;
  readonly open: (config: { readonly url: string; readonly max: number }) => DriverPool;
  readonly listen: typeof openPostgresJsListen;
} {
  if (driver === "pg") {
    return {
      kind: 2,
      connect: connectPg as typeof connectPostgres,
      open: openPgPool,
      listen: openPgListen,
    };
  }
  if (driver === "bun") {
    return {
      kind: 4,
      connect: connectBun as typeof connectPostgres,
      open: openBunPool,
      listen: openBunListen,
    };
  }
  return {
    kind: 1,
    connect: connectPostgres,
    open: openPostgresPool,
    listen: openPostgresJsListen,
  };
}

/** What the process measured after the hub settled. */
type Result = {
  readonly driver: Driver;
  readonly variant: Variant;
  readonly order: readonly string[];
  readonly warnings: readonly string[];
  readonly heartsMade: number;
  readonly heartsLive: number;
  readonly opens: number;
  readonly opened: number;
  readonly closed: number;
  /** Listen connections still on the server. `undefined` for PGlite. */
  readonly backends: number | undefined;
  /** PGlite listeners still subscribed. `undefined` for the other drivers. */
  readonly listeners: number | undefined;
  readonly extra?: Record<string, unknown>;
};

function report(
  partial: Pick<Result, "backends" | "listeners"> & { extra?: Record<string, unknown> },
): void {
  const result: Result = {
    driver,
    variant,
    order,
    warnings,
    heartsMade,
    heartsLive: hearts.size,
    opens: counts.opens,
    opened: counts.opened,
    closed: counts.closed.size,
    ...partial,
  };
  console.log(JSON.stringify(result));
}

async function listenBackends(admin: Backends): Promise<number> {
  const rows = await admin.unsafe(
    "select count(*)::int as n from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
  );
  return Number((rows[0] as unknown as { n: number }).n);
}

/** Runs the steps every variant shares, once the scenario has put the hub where it wants it. */
async function tearDown(waiting: Promise<unknown>, arrive: () => Promise<void>): Promise<void> {
  await arrive();
  order.push("reached");
  readGate.open();
  const row = await waiting;
  if ((row as { id?: number } | undefined)?.id !== 1) throw new Error("until found the wrong row");
  order.push("until-resolved");
  trap.release();
  order.push("released");
  await sleep(SETTLE_MS);
}

/** Starts a delay proxy in front of `url`. Every chunk waits `ms` in each direction. */
async function delayProxy(
  url: string,
  ms: number,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const target = new URL(url);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    sockets.add(client).add(upstream);
    const pipe = (from: net.Socket, to: net.Socket): void => {
      from.on("data", (chunk) => {
        setTimeout(() => {
          if (!to.destroyed) to.write(chunk);
        }, ms);
      });
      from.on("close", () => {
        setTimeout(() => to.destroy(), ms);
      });
      from.on("error", () => undefined);
    };
    pipe(client, upstream);
    pipe(upstream, client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const proxied = new URL(url);
  proxied.hostname = "127.0.0.1";
  proxied.port = String((server.address() as net.AddressInfo).port);
  return {
    url: proxied.href.replace(/\/$/, ""),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function runPglite(): Promise<void> {
  const real = await openPglite();
  let active = 0;
  const pool = gatedPool(real, {
    listen: {
      value: async (channel: string, onNotify: (payload: string) => void) => {
        const stop = await real.listen?.(channel, (payload) => {
          if (!isPing(channel)) {
            onNotify(payload);
            return;
          }
          void hooks.notified(1, channel).then(() => {
            onNotify(payload);
          });
        });
        if (stop === undefined) throw new Error("PGlite lost its listen");
        active += 1;
        await hooks.listen(1, channel);
        return async () => {
          active -= 1;
          await stop();
        };
      },
    },
  });
  for (const statement of renderCatalog(app.catalog, "public")) await real.execute(statement);
  await real.execute("insert into orders (id, status) values (1, 'paid')");
  const db = await connectPglite(pool, { schema: app });
  await db.connected;
  const waiting = db.orders.until({ query: { where: { id: 1 } }, timeout: "20s" });
  await tearDown(waiting, async () => {
    if (variant === "settled") await waitFor(() => heartsMade >= 1, "the hub armed its heartbeat");
    else await trap.reached;
    if (variant === "ping-wait") await sleep(60);
  });
  report({ backends: undefined, listeners: active });
  await db.close();
  await real.close();
}

async function runPostgres(): Promise<void> {
  const fresh = await createIsolatedDatabase();
  const admin = openAdmin(fresh.url);
  try {
    for (const statement of renderCatalog(app.catalog, "public")) await admin.unsafe(statement);
    if (variant === "until-proxy") {
      await runUntilProxy(fresh.url, admin);
      return;
    }
    await admin.unsafe("insert into orders (id, status) values (1, 'paid')");
    const { kind, connect, open, listen } = wire();
    const pool = gatedPool(open({ url: fresh.url, max: 1 }));
    const db = connect(pool, { schema: app, listen: fresh.url });
    await db.connected;
    // `connect` arms its own opener. Wait for that load, then put the slow one on top.
    await sleep(50);
    registerListenDriver(kind, slowOpener(listen));
    const waiting = db.orders.until({ query: { where: { id: 1 } }, timeout: "20s" });
    await tearDown(waiting, async () => {
      if (variant === "settled" || variant === "reconnect-timer" || variant === "reconnect") {
        await waitFor(() => heartsMade >= 1, "the hub armed its heartbeat");
      }
      if (variant === "reconnect" || variant === "reconnect-timer") {
        await admin.unsafe(
          "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'okm-listen' and datname = current_database()",
        );
      }
      if (variant === "reconnect-timer")
        await waitFor(() => warnings.length > 0, "the hub lost its socket");
      else if (variant !== "settled") await trap.reached;
      if (variant === "ping-wait") await sleep(60);
    });
    report({ backends: await listenBackends(admin), listeners: undefined });
    await db.close();
  } finally {
    await admin.end({ timeout: 5 });
    await fresh.close();
  }
}

/** The `until.ts` program of the watch page, with the listen connection a slow link away. */
async function runUntilProxy(url: string, admin: Backends): Promise<void> {
  const proxy = await delayProxy(url, Number(delayArg ?? "100"));
  const db = wire().connect(url, { schema: app, listen: proxy.url });
  let first: unknown;
  let second = "none";
  try {
    const waiting = db.orders.until({ query: { where: { id: 1, status: "paid" } }, timeout: "5s" });
    setTimeout(() => {
      db.orders.insert({ id: 1, status: "paid" }).then(
        () => undefined,
        () => undefined,
      );
    }, 100);
    first = await waiting;
    try {
      await db.orders.until({ query: { where: { id: 2, status: "paid" } }, timeout: "1s" });
    } catch (error) {
      second = (error as { kind?: string }).kind ?? "error";
    }
  } finally {
    await db.close();
  }
  await sleep(SETTLE_MS);
  report({ backends: await listenBackends(admin), listeners: undefined, extra: { first, second } });
  await proxy.close();
}

if (driver === "PGlite") await runPglite();
else await runPostgres();

// A live heartbeat would keep this process open for the 30 s it waits. The test
// has the result. Say so here, so a failing run ends at once.
if (hearts.size > 0) process.exit(3);
