/**
 * node-postgres adapter (`okmodel/pg/pg`).
 *
 * One pool per `open` call. `pg` is an optional peer of this entry.
 * Idle clients are unref'd (`allowExitOnIdle`). The pool closes an idle
 * client after `idleTimeout` (default 30 s; `0` keeps it). Cancel sends a
 * Postgres CancelRequest on a side socket. That socket is unref'd. A
 * connection that was sent a cancel is closed when it is released and is never
 * returned to the pool (see {@link sentCancel}).
 */

import { stampSearchPath } from "./search-path.js";
import net from "node:net";
import pg, { type PoolClient, type QueryConfig, type QueryResult } from "pg";

import type {
  DriverConnection,
  DriverPool,
  DriverPoolConfig,
  DriverStats,
  WireValue,
} from "../../contracts/driver.js";
import type { NamedFeature } from "../../contracts/feature.js";
import { namedMode, type Duration } from "../../contracts/option.js";
import { markPushDriver, NODE_POSTGRES_CAPABILITIES } from "../capabilities.js";
import {
  driverErrors,
  mapFailure,
  rejectCancelled,
  rejectClosed,
  rejectTimedOut,
} from "../failure.js";
import { lazyNames, reportNames, runCall, viaNames, type Names } from "./call.js";
import { idleMs, readIdleTimeout } from "./idle-ms.js";
import { startupClient } from "./startup-client.js";
import { noticeBuffer, WireSession, type WireQuery } from "./session.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let nodepostgresExtraModule: Promise<typeof import("./nodepostgres-extra.js")> | undefined;
let drainModule: Promise<typeof import("./drain.js")> | undefined;

export { NODE_POSTGRES_CAPABILITIES as capabilities } from "../capabilities.js";

/** Options for {@link open}. */
export type NodePostgresConfig = DriverPoolConfig & {
  /** Connection URL for this endpoint. */
  readonly url: string;
  /**
   * How long a pool connection may sit unused before node-postgres closes it.
   *
   * A duration: a number of milliseconds, or digits and `ms`, `s`, `m`, `h`, or `d`.
   * Omitted means 30 seconds. `0` keeps idle connections until the pool closes.
   * The same parser as `connect({ idleTimeout })`.
   */
  readonly idleTimeout?: Duration;
  /**
   * Named prepared statements. Leave this out for the unnamed protocol.
   *
   * Unnamed is the default. It stays valid behind a pooler in transaction mode.
   * Behind a transaction-mode pooler it needs `max_prepared_statements` above 0, or it turns itself off.
   */
  readonly prepared?: NamedFeature;
  /** Session search path for every connection in the pool. */
  readonly searchPath?: string;
  /** TLS mode passed to node-postgres. */
  readonly ssl?: boolean | "require" | "allow" | "prefer" | "verify-full" | object;
};

/** What a checkout needs from the pool that opened it. */
export type HeldPool = {
  readonly pool: InstanceType<typeof pg.Pool>;
  readonly acquireMs: number | undefined;
  readonly counters: Counters;
  readonly notices: ReturnType<typeof noticeBuffer>;
  readonly names: Names | undefined;
  readonly isClosed: () => boolean;
  /** The path every connection started with, put back when a reserved one is released. */
  readonly searchPath: string | undefined;
};

/** Pool occupancy. */
export type Counters = {
  reserved: number;
  busy: number;
  reservedBusy: number;
  waiting: number;
};

const CANCEL_CODE = 80877102;

/**
 * After a call aborts, how long the query may still settle before the
 * checked-out client is destroyed.
 *
 * Cancel should finish as `57014`, and the connection is then closed. A
 * backend that is already gone never answers; leaving that client checked out
 * pins a pool slot until the socket times out.
 */
const ABORT_GRACE_MS = 250;

/**
 * Clients that were sent a CancelRequest.
 *
 * PostgreSQL delivers a cancel to the backend, not to a statement. One that
 * arrives after the statement finished lands on whatever the connection runs
 * next, and that statement fails with `57014`. The caller cannot tell the two
 * apart, so a client in this set is closed on release, not reused.
 */
const cancelled = new WeakSet<object>();

/**
 * Whether a CancelRequest was sent for this client.
 *
 * @param client - A checked-out client
 * @returns `true` when release must close it instead of returning it to the pool
 */
export function sentCancel(client: object): boolean {
  return cancelled.has(client);
}

const identity = (value: string): string => value;

/**
 * Attaches the one error listener a pool or a checked-out client can use.
 *
 * node-postgres types list `connect` and `notification` only. An idle pool
 * client and a `LISTEN` client both emit `error` with no listener, and that
 * is an uncaught exception. The default handler ignores it. The pool has
 * already removed an idle client.
 *
 * @param source - Pool or client
 * @param handle - What to do with the error
 */
export function armDriverError(source: object, handle: (error?: unknown) => void = () => {}): void {
  (source as { on(event: "error", listener: (error: unknown) => void): void }).on("error", handle);
}

/**
 * Records an idle or checked-out client error on the notice path (B-44).
 *
 * Does not throw. The pool has already dropped a dead idle client.
 *
 * @param notices - Pool notice buffer
 * @param error - The `error` event value
 */
export function logClientError(
  notices: { push(notice: { severity: string; message: string; code?: string }): void },
  error: unknown,
): void {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "client error";
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? Reflect.get(error, "code")
      : undefined;
  notices.push({
    severity: "ERROR",
    message,
    ...(typeof code === "string" && code.length > 0 ? { code } : {}),
  });
}

/** Text values stay text. The dialect owns parsing. */
const WIRE = {
  getTypeParser(): (value: string) => string {
    return identity;
  },
};

/** Keys {@link open} takes. */
const OPEN_KEYS = [
  "url",
  "max",
  "idleTimeout",
  "timeouts",
  "prepared",
  "searchPath",
  "ssl",
  "driver",
] as const;

/**
 * Refuses a key the public `open()` does not take.
 *
 * @param config - What the public `open()` was given, without topology fields
 * @throws OKM1120 for an unknown key, `idleTimeoutMs`, or a bad `idleTimeout`
 */
export function acceptOpen(config: object): void {
  readIdleTimeout(config, OPEN_KEYS);
}

/**
 * Opens a node-postgres pool for one endpoint.
 *
 * `idleTimeout` is a duration, the same as `connect()`. An unknown key,
 * including `idleTimeoutMs`, is OKM1120.
 *
 * @param config - URL, pool size, idle timeout, and TLS
 * @returns The pool
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export function open(config: NodePostgresConfig): DriverPool {
  const idle = readIdleTimeout(config, OPEN_KEYS);
  const max = config.max ?? 10;
  // Default 10 s so a storm cannot leave reserve() unsettled (B-44 companion).
  const acquireMs = config.timeouts?.acquire ?? 1e4;
  const counters: Counters = { reserved: 0, busy: 0, reservedBusy: 0, waiting: 0 };
  const inflight = new Set<WireQuery>();
  const notices = noticeBuffer();
  let closed = false;
  let closing: Promise<void> | undefined;
  const isClosed = (): boolean => closed;
  const names =
    namedMode(config.prepared, "open()") !== undefined ? lazyNames("node-postgres") : undefined;

  const pool = new pg.Pool({
    connectionString: config.url,
    max,
    idleTimeoutMillis: idleMs(idle),
    allowExitOnIdle: true,
    connectionTimeoutMillis: acquireMs,
    application_name: "okmodel",
    types: WIRE,
    ...(config.ssl !== undefined ? { ssl: config.ssl } : {}),
    Client: startupClient(pg.Client, config.searchPath),
    ...(config.driver as object | undefined),
  });
  // Clients whose socket may still be open, for `close()`.
  const open = new Set<object>();
  pool.on("remove", (client) => open.delete(client));
  // The pool has already removed the idle client before this runs.
  armDriverError(pool, (error) => {
    logClientError(notices, error);
  });
  pool.on("connect", (client) => {
    open.add(client);
    client.on("notice", (notice) => {
      notices.push(notice);
    });
    // Stay on the client after checkout removes the pool idle listener (B-44).
    armDriverError(client, (error) => {
      logClientError(notices, error);
    });
  });

  const root = new WireSession(
    (text, params) => send(pool, text, params, names, undefined),
    notices,
    isClosed,
    true,
    () => {
      counters.busy += 1;
    },
    () => {
      counters.busy = Math.max(0, counters.busy - 1);
    },
    inflight,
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
  const checkout = (ownsBatch?: boolean): Promise<DriverConnection> =>
    closed
      ? rejectClosed()
      : (nodepostgresExtraModule ??= import("./nodepostgres-extra.js")).then((mod) =>
          mod.checkout(held, ownsBatch),
        );

  const opened: DriverPool = {
    capabilities: NODE_POSTGRES_CAPABILITIES,
    execute(text, params, options) {
      return runCall(closed, options, async (watch) => {
        // A dead idle client fails this call. node-postgres does not retry it.
        if (watch === undefined) return root.query(text, params, undefined);
        const client = await connectClient(pool, acquireMs, counters);
        // The call timed out while it waited for a pool slot. Release the
        // client without a query so a backlog of aborted checkouts cannot
        // pin every connection.
        if (watch.signal.aborted) {
          client.release();
          return watch.reason() === "cancelled" ? rejectCancelled() : rejectTimedOut();
        }
        counters.busy += 1;
        // `connect` already logs client errors. This listener only marks the
        // checkout dead, and it is removed on release so timed calls cannot
        // stack `error` listeners on a reused client.
        const slot = trackCheckout(client, () => {
          counters.busy = Math.max(0, counters.busy - 1);
        });
        const session = new WireSession(
          (statement, values) => send(client, statement, values, names, client),
          notices,
          isClosed,
          true,
          () => undefined,
          () => undefined,
          inflight,
        );
        const onAbort = (): void => {
          slot.abandon();
        };
        if (watch.signal.aborted) onAbort();
        else watch.signal.addEventListener("abort", onAbort, { once: true });
        try {
          return await session.query(text, params, watch);
        } finally {
          watch.signal.removeEventListener("abort", onAbort);
          slot.release();
        }
      });
    },
    async batch(statements, options) {
      const connection = await checkout(true);
      try {
        return await connection.batch(statements, options);
      } finally {
        await connection.release();
      }
    },
    reserve: () => checkout(),
    outcome: (id, timeout) =>
      (nodepostgresExtraModule ??= import("./nodepostgres-extra.js")).then((mod) =>
        mod.outcome(config, id, timeout),
      ),
    stream(text, params) {
      return (async function* () {
        const { streamRows } = await (nodepostgresExtraModule ??=
          import("./nodepostgres-extra.js"));
        yield* streamRows(checkout, text, params);
      })();
    },
    listen(channel, onNotify) {
      if (closed) return rejectClosed();
      return (nodepostgresExtraModule ??= import("./nodepostgres-extra.js")).then((mod) =>
        mod.listen(held, channel, onNotify),
      );
    },
    cancel() {
      for (const pending of inflight) pending.cancel?.();
    },
    stats: () => statsOf(counters, max),
    close(graceMs?: number) {
      closed = true;
      return (closing ??= (drainModule ??= import("./drain.js")).then((mod) =>
        mod.drainPool(pool, open, graceMs),
      ));
    },
  };
  if (names !== undefined) reportNames(opened, names);
  markPushDriver(opened, 2);
  Object.defineProperty(opened, Symbol.for("okm.driver.entry"), { value: "pg" });
  return stampSearchPath(opened, config.searchPath);
}

export function send(
  runner: { query(config: QueryConfig): Promise<QueryResult> },
  text: string,
  params: readonly WireValue[] | undefined,
  names: Names | undefined,
  client: PoolClient | undefined,
): WireQuery {
  const bound = params !== undefined && params.length > 0;
  // A statement with no parameter stays a simple query, as on postgres.js: the joined
  // `COMMIT; RESET ALL; ...` is several commands, and a named statement takes one.
  const attempt = (name: string | undefined): Promise<QueryResult> =>
    runner.query({
      text,
      rowMode: "array",
      types: WIRE,
      ...(bound ? { values: params } : {}),
      ...(name !== undefined ? { name } : {}),
    });
  const pending = (
    names === undefined ? attempt(undefined) : viaNames(names, text, bound, attempt)
  ) as WireQuery;
  if (client !== undefined) pending.cancel = () => cancelBackend(client);
  return pending;
}

/**
 * Sends a CancelRequest on a new socket and drops it.
 *
 * The query connection stays up and receives `57014`. The side socket is
 * unref'd so it does not keep a finished script alive. The client is marked
 * ({@link sentCancel}): whoever releases it closes it.
 *
 * @param client - The backend running the statement
 */
export function cancelBackend(client: PoolClient): void {
  const pid = client.processID;
  const secret = client.secretKey;
  if (typeof pid !== "number" || typeof secret !== "number") return;
  cancelled.add(client);
  const socket =
    client.host.startsWith("/") === true
      ? net.connect(client.host)
      : net.connect(client.port, client.host);
  socket.unref();
  socket.once("error", () => {
    socket.destroy();
  });
  socket.once("connect", () => {
    const bytes = Buffer.alloc(16);
    bytes.writeInt32BE(16, 0);
    bytes.writeInt32BE(CANCEL_CODE, 4);
    bytes.writeInt32BE(pid, 8);
    bytes.writeInt32BE(secret, 12);
    socket.end(bytes);
  });
}

/**
 * Tracks one checked-out client until the timed call finishes.
 *
 * A connection `error` destroys the client on release instead of returning it
 * to the pool, and so does a sent cancel ({@link sentCancel}). If the call
 * aborts and the query does not settle, the client is destroyed after
 * {@link ABORT_GRACE_MS} so the slot cannot stay pinned.
 *
 * @param client - The checked-out client
 * @param done - Runs once, when the checkout is released
 * @returns Abandon on abort, and release when the call ends
 */
function trackCheckout(client: PoolClient, done: () => void): { abandon(): void; release(): void } {
  let dead = false;
  let released = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const onError = (): void => {
    dead = true;
  };
  const events = client as unknown as {
    on(event: "error", listener: () => void): void;
    removeListener(event: "error", listener: () => void): void;
  };
  events.on("error", onError);
  const release = (): void => {
    if (released) return;
    released = true;
    if (grace !== undefined) clearTimeout(grace);
    events.removeListener("error", onError);
    done();
    client.release(dead || sentCancel(client) ? true : undefined);
  };
  return {
    abandon() {
      if (released || grace !== undefined) return;
      grace = setTimeout(() => {
        dead = true;
        release();
      }, ABORT_GRACE_MS);
      grace.unref();
    },
    release,
  };
}

export function connectClient(
  pool: InstanceType<typeof pg.Pool>,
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
    pool.connect().then(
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

function statsOf(counters: Counters, size: number): DriverStats {
  return {
    size,
    idle: Math.max(0, size - counters.reserved - counters.busy),
    inflight: counters.busy + counters.reservedBusy,
    waiting: counters.waiting,
  };
}
