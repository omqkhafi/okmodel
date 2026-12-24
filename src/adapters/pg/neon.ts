/**
 * Neon adapter (`okmodel/pg/neon`).
 *
 * `@neondatabase/serverless` is an optional peer. This module is the only
 * place that imports it. `transport: Neon.ws` (the default) is a pooled
 * WebSocket client with interactive transactions. `transport: Neon.http` is one HTTP
 * request per statement, and `batch` is the driver's non-interactive
 * transaction. A positive `timeout` is refused: neither transport aborts a
 * statement the server has already started.
 *
 * The first WebSocket `open` sets `webSocketConstructor` only when it is
 * still unset, so a caller can install one first. A transaction-mode pooler
 * does not promise session state. One small compute can reuse a backend, so
 * a custom `SET`, `LISTEN`, or a prepared statement may still be visible.
 */

import { Client, Pool, neonConfig, type PoolClient } from "@neondatabase/serverless";

import type {
  DriverConnection,
  DriverPool,
  DriverPoolConfig,
  DriverStats,
  ExecuteOptions,
  Statement,
  WireValue,
} from "../../contracts/driver.js";
import type { NamedFeature } from "../../contracts/feature.js";
import { namedMode, readTag, refuseValue, type Duration } from "../../contracts/option.js";
import { NEON_WEBSOCKET_CAPABILITIES } from "../capabilities.js";
import { driverErrors, mapFailure, rejectCancelled, rejectClosed } from "../failure.js";
import { lazyNames, reportNames, runCall, viaNames, type Names } from "./call.js";
import { idleMs, readIdleTimeout } from "./idle-ms.js";
import { noTimeout } from "./no-inflight-timeout.js";
import { noticeBuffer, WireSession, type WireQuery } from "./session.js";
import { startupClient } from "./startup-client.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let lazyErrorsModule: Promise<typeof import("../lazy-errors.js")> | undefined;
let neonHttpModule: Promise<typeof import("./neon-http.js")> | undefined;
let neonExtraModule: Promise<typeof import("./neon-extra.js")> | undefined;
let drainModule: Promise<typeof import("./drain.js")> | undefined;

export {
  NEON_WEBSOCKET_CAPABILITIES as capabilities,
  NEON_HTTP_CAPABILITIES as httpCapabilities,
} from "../capabilities.js";

/**
 * How {@link open} talks to Neon.
 *
 * `http` is one request per statement and has no interactive transaction.
 * `ws` is a pooled WebSocket client. Anything else, including the old `mode` strings, is OKM1120 from `connect()`.
 */
export const Neon = {
  /** One HTTP request per statement. `batch()` is atomic. There is no interactive `tx()`. */
  http: Object.freeze({ "~neon": "http" as const }),
  /** A pooled WebSocket client with interactive transactions. This is the default. */
  ws: Object.freeze({ "~neon": "ws" as const }),
};
Object.freeze(Neon);

/** One member of {@link Neon}. */
export type NeonTransport = (typeof Neon)[keyof typeof Neon];

const NEON_FIX = 'Pass Neon.http or Neon.ws from "okmodel/pg/neon".';

/**
 * Reads {@link NeonConfig.transport}. Omitted means WebSocket.
 *
 * @param value - The caller's transport
 * @returns `http` or `ws`
 */
export function neonTransport(value: unknown): "http" | "ws" {
  if (value === undefined) return "ws";
  const found = readTag(value, "~neon", ["http", "ws"] as const);
  if (found !== undefined) return found;
  return refuseValue("connect()", "the option `transport`", value, NEON_FIX);
}

/** Options for {@link open}. */
export type NeonConfig = DriverPoolConfig & {
  /** Connection URL for this endpoint. */
  readonly url: string;
  /**
   * `Neon.ws` is a pooled WebSocket client. `Neon.http` is one-shot HTTP.
   *
   * Omitted means `Neon.ws`.
   */
  readonly transport?: NeonTransport;
  /**
   * How long a WebSocket pool connection may sit unused before it closes.
   *
   * A duration: a number of milliseconds, or digits and `ms`, `s`, `m`, `h`, or `d`.
   * Omitted means 30 seconds. `0` keeps idle connections until the pool closes.
   * The same parser as `connect({ idleTimeout })`. HTTP mode refuses an explicit
   * value with OKM1111.
   */
  readonly idleTimeout?: Duration;
  /**
   * Named prepared statements. Leave this out for the unnamed protocol.
   *
   * Unnamed is the default. It stays valid behind a pooler in transaction mode.
   * Behind a transaction-mode pooler it needs `max_prepared_statements` above 0, or it turns itself off. HTTP ignores it.
   */
  readonly prepared?: NamedFeature;
  /** Session search path for every WebSocket connection in the pool. */
  readonly searchPath?: string;
};

/** Pool occupancy. */
export type Counters = {
  reserved: number;
  busy: number;
  reservedBusy: number;
  waiting: number;
};

/** What a WebSocket checkout needs from the pool that opened it. */
export type HeldPool = {
  readonly pool: Pool;
  readonly acquireMs: number | undefined;
  readonly counters: Counters;
  readonly notices: ReturnType<typeof noticeBuffer>;
  readonly names: Names | undefined;
  readonly isClosed: () => boolean;
  /** The path every connection started with, put back when a reserved one is released. */
  readonly searchPath: string | undefined;
};

/** A client that can run one array-mode statement. */
type Queryable = {
  query(config: {
    text: string;
    values?: readonly WireValue[];
    rowMode: "array";
    types: typeof WIRE;
    name?: string;
  }): Promise<unknown>;
};

const CONNECT_MS = 30_000;

/**
 * Set on the config passed to {@link open} when the caller is bounding startup.
 *
 * The WebSocket pool is then returned before the first socket opens, so
 * `connected` can settle on the caller's signal or timeout.
 */
export const neonEarly: unique symbol = Symbol();

/** The Neon `Pool` behind a WebSocket driver, so a startup bound can drop its sockets. */
export const neonPool: unique symbol = Symbol();

/**
 * HTTP startup hook. Called with `true` to abort fetches still in flight, and
 * with `false` once the check has finished.
 */
export const neonSettle: unique symbol = Symbol();

export const WIRE = {
  getTypeParser(): (value: string) => string {
    return (value) => value;
  },
};

/** Keys {@link open} takes. */
const OPEN_KEYS = [
  "url",
  "transport",
  "max",
  "idleTimeout",
  "timeouts",
  "prepared",
  "searchPath",
  "driver",
] as const;

/**
 * Opens a Neon pool for one endpoint.
 *
 * WebSocket mode connects once before returning, so a later short acquire
 * timeout measures the queue and not a cold start. HTTP mode does not open a
 * socket. HTTP mode refuses `idleTimeout` and `searchPath` with OKM1111.
 * An unknown key, including `idleTimeoutMs`, is OKM1120.
 *
 * @param config - URL, transport, pool size, and idle timeout
 * @returns The pool
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export async function open(config: NeonConfig): Promise<DriverPool> {
  const idle = readIdleTimeout(config, OPEN_KEYS);
  if (neonTransport(config.transport) === "http") {
    if (idle !== undefined) {
      return (lazyErrorsModule ??= import("../lazy-errors.js")).then((mod) =>
        mod.refused("idleTimeout"),
      );
    }
    // HTTP is one request per statement. The driver also drops startup options.
    if (config.searchPath !== undefined) {
      return (lazyErrorsModule ??= import("../lazy-errors.js")).then((mod) =>
        mod.refused("searchPath"),
      );
    }
    return (neonHttpModule ??= import("./neon-http.js")).then((mod) => mod.openHttp(config));
  }
  return openWebSocket(config, true, idle);
}

/**
 * Opens a replica pool without the connect-time WebSocket warm-up.
 *
 * A refused or unresolvable replica would reject `open` and abort the whole
 * topology. The pool stays, the first probe fails, and later probes connect
 * when the replica answers. A primary still uses {@link open}, which warms
 * and rejects. HTTP mode never warms.
 *
 * @param config - URL, mode, pool size, and acquire timeout
 * @returns The pool
 */
export function openReplica(config: NeonConfig): Promise<DriverPool> {
  if (neonTransport(config.transport) === "http") return open(config);
  return openWebSocket(config, false, readIdleTimeout(config, OPEN_KEYS));
}

/**
 * Checks out one WebSocket client.
 *
 * The wait uses `timeouts.acquire`. A timeout is OKM1846 and does not keep the
 * client.
 *
 * @param pool - Neon pool
 * @param acquireMs - Wait ceiling, when one was set
 * @param counters - Pool occupancy
 * @returns The client
 */
export function connectClient(
  pool: Pool,
  acquireMs: number | undefined,
  counters: Counters,
): Promise<PoolClient> {
  counters.waiting += 1;
  let settled = false;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (acquireMs !== undefined) {
      timer = setTimeout(() => {
        settled = true;
        counters.waiting = Math.max(0, counters.waiting - 1);
        void driverErrors().then((errors) => {
          reject(errors.acquireTimeout());
        });
      }, acquireMs);
    }
    // The merged `Pool` overloads resolve a no-arg `connect()` to the callback form.
    take(pool).then(
      (client) => {
        if (settled) {
          client.release();
          return;
        }
        if (timer !== undefined) clearTimeout(timer);
        counters.waiting = Math.max(0, counters.waiting - 1);
        resolve(client);
      },
      (error: unknown) => {
        if (settled) return;
        if (timer !== undefined) clearTimeout(timer);
        counters.waiting = Math.max(0, counters.waiting - 1);
        void mapFailure(error).then(reject);
      },
    );
  });
}

/**
 * Sends one statement and returns the driver's promise.
 *
 * @param runner - Pool or checked-out client
 * @param text - SQL
 * @param params - Wire parameters
 * @param names - The pool's named statements. Absent for an unnamed pool
 * @returns The pending result
 */
export function send(
  runner: Queryable,
  text: string,
  params: readonly WireValue[] | undefined,
  names: Names | undefined,
): WireQuery {
  const bound = params !== undefined && params.length > 0;
  const attempt = (name: string | undefined) =>
    runner.query({
      text,
      rowMode: "array" as const,
      types: WIRE,
      ...(bound ? { values: params } : {}),
      ...(name !== undefined ? { name } : {}),
    });
  return (
    names === undefined ? attempt(undefined) : viaNames(names, text, bound, attempt)
  ) as WireQuery;
}

async function openWebSocket(
  config: NeonConfig,
  warm: boolean,
  idle: number | undefined,
): Promise<DriverPool> {
  ensureWebSocket();
  const max = config.max ?? 10;
  const acquireMs = config.timeouts?.acquire;
  const counters: Counters = { reserved: 0, busy: 0, reservedBusy: 0, waiting: 0 };
  const notices = noticeBuffer();
  let closed = false;
  let closing: Promise<void> | undefined;
  const isClosed = (): boolean => closed;
  const names = namedMode(config.prepared, "open()") !== undefined ? lazyNames("Neon") : undefined;
  const running = new Set<Promise<unknown>>();
  const pool = new Pool({
    connectionString: config.url,
    max,
    idleTimeoutMillis: idleMs(idle),
    allowExitOnIdle: true,
    connectionTimeoutMillis: CONNECT_MS,
    application_name: "okmodel",
    types: WIRE,
    Client: startupClient(Client, config.searchPath),
    ...(config.driver as object | undefined),
  });
  pool.on("error", () => undefined);
  // Clients whose socket may still be open, for `close()`.
  const open = new Set<object>();
  pool.on("connect", (client: object) => open.add(client));
  pool.on("remove", (client: object) => open.delete(client));
  const root = new WireSession(
    (text, params) => send(pool, text, params, names),
    notices,
    isClosed,
    false,
    () => {
      counters.busy += 1;
    },
    () => {
      counters.busy = Math.max(0, counters.busy - 1);
    },
  );
  const held: HeldPool = {
    pool,
    acquireMs,
    counters,
    notices,
    names,
    isClosed,
    searchPath: config.searchPath,
  };
  const checkout = (): Promise<DriverConnection> =>
    closed
      ? rejectClosed()
      : (neonExtraModule ??= import("./neon-extra.js")).then((mod) => mod.checkout(held));
  const driver = Object.assign(
    {
      capabilities: NEON_WEBSOCKET_CAPABILITIES,
      // Names the driver in a refusal (`connect({ tx: { onLostCommit: LostCommit.resolve } })`).
      [Symbol.for("okm.driver")]: "Neon (WebSocket)",
      execute(
        text: string,
        params: readonly WireValue[] | undefined,
        options: ExecuteOptions | undefined,
      ) {
        const refused = noTimeout(options);
        if (refused !== undefined) return refused;
        if (closed) return rejectClosed();
        const next = releasedSignal(options);
        if (next === null) return rejectCancelled();
        const call = runCall(closed, next, (watch) => root.query(text, params, watch));
        running.add(call);
        const forget = (): void => {
          running.delete(call);
        };
        call.then(forget, forget);
        return call;
      },
      async batch(statements: readonly Statement[], options: ExecuteOptions | undefined) {
        const refused = noTimeout(options);
        if (refused !== undefined) return refused;
        if (releasedSignal(options) === null) return rejectCancelled();
        const connection = await checkout();
        try {
          const next = releasedSignal(options);
          if (next === null) return await rejectCancelled();
          return await connection.batch(statements, next);
        } finally {
          await connection.release();
        }
      },
      reserve: () => checkout(),
      stats: () => statsOf(counters, max),
      close(graceMs?: number) {
        closed = true;
        // `pool.end()` resolves while a statement is still running (neon 1.2.1 and later).
        return (closing ??= (drainModule ??= import("./drain.js")).then((mod) =>
          mod.drainPool(pool, open, graceMs, running),
        ));
      },
    } satisfies DriverPool,
    { [neonPool]: pool },
  );
  Object.defineProperty(driver, Symbol.for("okm.driver.entry"), { value: "neon" });
  if (names !== undefined) reportNames(driver, names);
  // A replica stays a pool when its first socket fails. The probe connects later.
  if (!warm) return driver;
  const warming = take(pool).then((client) => {
    client.release();
  });
  // A bounded startup check has to return a client before this socket opens.
  if (neonEarly in config) {
    void warming.catch(() => undefined);
    return driver;
  }
  try {
    await warming;
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw await mapFailure(error);
  }
  return driver;
}

/**
 * Drops `signal` once an abort can no longer stop the statement.
 *
 * An abort that has already fired returns `null`: the caller rejects with
 * `cancelled` and sends nothing. A later abort is ignored. Neon cannot cancel
 * a statement it has sent. `timeout` is kept. This driver does not read `route`.
 *
 * @param options - Per-call options
 * @returns Options with no signal, the same object when there was none, or `null`
 */
export function releasedSignal(
  options: ExecuteOptions | undefined,
): ExecuteOptions | undefined | null {
  const signal = options?.signal;
  if (signal?.aborted === true) return null;
  if (signal === undefined) return options;
  const timeout = options?.timeout;
  return timeout === undefined ? undefined : { timeout };
}

/**
 * The promise form of `pool.connect()`.
 *
 * The published `Pool` type merges a callback overload that hides the promise.
 *
 * @param pool - Neon pool
 * @returns The checked-out client
 */
function take(pool: Pool): Promise<PoolClient> {
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  return connect();
}

function ensureWebSocket(): void {
  if (neonConfig.webSocketConstructor === undefined && typeof WebSocket === "function") {
    neonConfig.webSocketConstructor = WebSocket;
  }
}

/**
 * Pool occupancy as {@link DriverStats}.
 *
 * @param counters - Pool occupancy
 * @param size - Pool size
 * @returns The stats
 */
export function statsOf(counters: Counters, size: number): DriverStats {
  return {
    size,
    idle: Math.max(0, size - counters.reserved - counters.busy),
    inflight: counters.busy + counters.reservedBusy,
    waiting: counters.waiting,
  };
}
