/**
 * Bun.sql adapter (`okmodel/pg/bun`).
 *
 * Bun's built-in client. There is no package to install. This module is the
 * only place that imports `bun`. It runs on Bun; another runtime cannot load
 * that import.
 *
 * `idleTimeout` is a duration (default 30 s; `0` disables). A
 * finished script that sets `0` exits without `close()`. `Query.cancel()` does
 * not abort the backend, so `cancel` is false. Server notices are not surfaced.
 */

import { stampSearchPath } from "./search-path.js";
import { SQL as BunSQL } from "bun";

import type { SQL } from "./bun-sql.js";
import type { OutcomeClient } from "./bunsql-extra.js";

import type {
  DriverConnection,
  DriverPool,
  DriverPoolConfig,
  DriverStats,
  ExecuteOptions,
  WireValue,
} from "../../contracts/driver.js";
import type { NamedFeature } from "../../contracts/feature.js";
import { namedMode, type Duration } from "../../contracts/option.js";
import { BUNSQL_CAPABILITIES, markPushDriver } from "../capabilities.js";
import { rejectClosed } from "../failure.js";
import { assertBunFloor } from "./bun-floor.js";
import { closeWithin } from "./bun-close.js";
import { runCall, type Watch } from "./call.js";
import { idleMs, readIdleTimeout } from "./idle-ms.js";
import type { Named, Sender } from "./bunsql-named.js";
import type { NamedHint } from "./bunsql-shared.js";
import { noticeBuffer, WireSession, type WireQuery } from "./session.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let bunsqlExtraModule: Promise<typeof import("./bunsql-extra.js")> | undefined;
let bunClosedModule: Promise<typeof import("./bun-closed.js")> | undefined;

export { BUNSQL_CAPABILITIES as capabilities } from "../capabilities.js";

/** TLS values Bun.sql accepts that this adapter forwards. */
export type BunSqlTls =
  | boolean
  | "disable"
  | "allow"
  | "prefer"
  | "require"
  | "verify-ca"
  | "verify-full";

/** Options for {@link open}. */
export type BunSqlConfig = DriverPoolConfig & {
  /** Connection URL for this endpoint. */
  readonly url: string;
  /**
   * How long a pool connection may sit unused before Bun.sql closes it.
   *
   * A duration: a number of milliseconds, or digits and `ms`, `s`, `m`, `h`, or `d`.
   * Omitted means 30 seconds. `0` keeps idle connections until the pool closes.
   * The same parser as `connect({ idleTimeout })`. Bun.sql receives that many seconds.
   */
  readonly idleTimeout?: Duration;
  /**
   * The unnamed protocol (`prepare: false`). It is the default.
   *
   * `named()` from `okmodel/pg/named` runs key-based typed calls and raw statements on a second Bun
   * client opened with `prepare: true`. Every other call stays on the unnamed client. The result
   * cells Bun reads in binary there are turned back into text. A statement with a `json` or `jsonb`
   * parameter it cannot cast stays unnamed, because Bun encodes that string twice. The second client
   * has its own pool: `named({ max })`
   * sets its connections, and omitted means the smaller of `max` and 4. Bun opens
   * every connection of a client on first use. The named client opens on the
   * first named call, so a pool in named mode can hold `max` plus that many connections.
   */
  readonly prepared?: NamedFeature;
  /** Session search path for every connection in the pool. */
  readonly searchPath?: string;
  /** TLS mode passed to Bun.sql. */
  readonly ssl?: BunSqlTls | object;
  /**
   * SCRAM channel binding, passed as Bun.sql `channelBinding`.
   *
   * Absent leaves the driver and `PGCHANNELBINDING`.
   */
  readonly channelBinding?: "disable" | "prefer" | "require";
};

/** What a checkout needs from the pool that opened it. */
export type HeldPool = {
  readonly sql: SQL;
  /** The path every connection started with, put back when a reserved one is released. */
  readonly searchPath: string | undefined;
  readonly acquireMs: number | undefined;
  readonly counters: Counters;
  readonly notices: ReturnType<typeof noticeBuffer>;
  readonly isClosed: () => boolean;
  /**
   * Drops a pool Bun has wedged.
   *
   * `connection must be a PostgresSQLConnection` does not recover on the same
   * client, and `close()` on that client does not return. The next call uses
   * the replacement. A checkout still holding the dead client, or a `dead`
   * client that was already replaced, leaves the current client in place.
   *
   * @param dead - The client that rejected the statement
   * @returns The client the next statement should use, or `undefined` when the pool is closed
   */
  readonly replaceDead: (dead: SQL) => SQL | undefined;
};

const clientPools = new WeakSet<DriverPool>();

/**
 * Marks a pool opened for a client.
 *
 * A statement the caller marked `replay` that finds a dead socket is tried
 * once. A pool from raw {@link open} is not marked, so a statement the server
 * killed while it was running is not started again.
 *
 * @param pool - The pool `connect` just opened
 */
export function markClientPool(pool: DriverPool): void {
  clientPools.add(pool);
}

/** Pool occupancy. */
export type Counters = {
  reserved: number;
  busy: number;
  reservedBusy: number;
  waiting: number;
};

/** Keys the public `open()` takes. The URL parser may also set `channelBinding`. */
const PUBLIC_OPEN_KEYS = [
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
  readIdleTimeout(config, PUBLIC_OPEN_KEYS);
}

/**
 * Seconds Bun.sql stores for `idleTimeout`.
 *
 * Bun.sql takes seconds, not milliseconds. Omitted is 30. `0` keeps idle connections.
 * `open()` passes this value to the client.
 *
 * @param config - What `open()` was given
 * @returns Seconds passed to the Bun.sql client
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export function mappedIdleSeconds(config: BunSqlConfig): number {
  return resolvedIdle(config).seconds;
}

/** Milliseconds for the named pool, and seconds for the Bun.sql client. */
function resolvedIdle(config: BunSqlConfig): { readonly ms: number; readonly seconds: number } {
  const ms = idleMs(readIdleTimeout(config, [...PUBLIC_OPEN_KEYS, "channelBinding"]));
  return { ms, seconds: ms / 1_000 };
}

/**
 * Opens a Bun.sql pool for one endpoint.
 *
 * `idleTimeout` is a duration, the same as `connect()`. An unknown key,
 * including `idleTimeoutMs`, is OKM1120. Bun.sql stores the value in seconds.
 *
 * @param config - URL, pool size, idle timeout, and TLS
 * @returns The pool
 * @throws OkmError OKM1947 on a Bun below the floor
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export function open(config: BunSqlConfig): DriverPool {
  const { ms: idle, seconds } = resolvedIdle(config);
  assertBunFloor(Bun.version);
  const max = config.max ?? 10;
  const acquireMs = config.timeouts?.acquire;
  const counters: Counters = { reserved: 0, busy: 0, reservedBusy: 0, waiting: 0 };
  const notices = noticeBuffer();
  let closed = false;
  const isClosed = (): boolean => closed;
  // A backend the server has already closed. The next statement drains it
  // before reuse. The count lives on this pool, not at module scope.
  // `dropped` is cleared after a drain.
  let dropped = 0;

  const feature = namedMode(config.prepared, "open()");
  let namedPool: Promise<Named> | undefined;
  let untrack: (() => void) | undefined;
  const loadNamed = (): Promise<Named> =>
    (namedPool ??= (feature!.open() as Promise<typeof import("./bunsql-named.js")>).then((mod) =>
      mod.createNamed({
        url: config.url,
        max: feature!.max ?? Math.min(max, 4),
        idleTimeoutMs: idle,
        searchPath: config.searchPath,
        ssl: config.ssl,
        ...(config.channelBinding !== undefined ? { channelBinding: config.channelBinding } : {}),
        unnamed: (text, params) => send(slot.sql, text, params),
      }),
    ));

  const make = (): SQL =>
    new BunSQL(config.url, {
      max,
      idleTimeout: seconds,
      maxLifetime: 0,
      prepare: false,
      bigint: false,
      connectionTimeout: 5,
      connection: {
        application_name: "okmodel",
        ...(config.searchPath !== undefined ? { search_path: config.searchPath } : {}),
      },
      ...(config.ssl !== undefined ? { tls: config.ssl } : {}),
      ...(config.channelBinding !== undefined ? { channelBinding: config.channelBinding } : {}),
      ...(config.driver as object | undefined),
      onclose() {
        dropped += 1;
      },
    });
  const slot = { sql: make() };
  const replaceDead = (dead: SQL): SQL | undefined => {
    if (closed) return undefined;
    if (slot.sql !== dead || counters.reserved !== 0) return slot.sql;
    // The wedged client is not closed: close() does not return (oven-sh/bun#46166).
    slot.sql = make();
    dropped = 0;
    return slot.sql;
  };

  const root = new WireSession(
    (text, params) => send(slot.sql, text, params),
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
    get sql() {
      return slot.sql;
    },
    searchPath: config.searchPath,
    acquireMs,
    counters,
    notices,
    isClosed,
    replaceDead,
  };

  // A closed socket is drained before the statement is sent. A statement the
  // caller marked `replay` is tried once more when the connection was lost.
  const run = (
    text: string,
    params: readonly WireValue[] | undefined,
    watch: Watch | undefined,
    options: ExecuteOptions | undefined,
    via?: Sender,
  ): ReturnType<WireSession["query"]> => {
    const attempt = (): ReturnType<WireSession["query"]> => {
      const sent = dropped;
      return root
        .query(text, params, watch, via)
        .catch((error: unknown) =>
          (bunsqlExtraModule ??= import("./bunsql-extra.js")).then((mod) =>
            closed
              ? mod.cutByClose(error)
              : mod.recover(
                  slot.sql,
                  error,
                  options,
                  root.depth(),
                  clientPools.has(pool),
                  dropped > sent,
                  () => root.query(text, params, watch),
                  replaceDead,
                ),
          ),
        );
    };
    if (dropped === 0) return attempt();
    const seen = dropped;
    return (bunsqlExtraModule ??= import("./bunsql-extra.js")).then((mod) =>
      mod.drainClosed(slot.sql, replaceDead).then(() => {
        if (dropped === seen) dropped = 0;
        return attempt();
      }),
    );
  };
  const checkout = (ownsBatch?: boolean): Promise<DriverConnection> =>
    closed
      ? rejectClosed()
      : (bunsqlExtraModule ??= import("./bunsql-extra.js")).then((mod) =>
          mod.checkout(held, ownsBatch),
        );

  const pool: DriverPool = {
    capabilities: BUNSQL_CAPABILITIES,
    execute(text, params, options) {
      const hint =
        feature !== undefined ? (options as { named?: NamedHint } | undefined)?.named : undefined;
      return runCall(closed, options, (watch) =>
        hint === undefined
          ? run(text, params, watch, options)
          : loadNamed().then((named) =>
              run(text, params, watch, options, named.route(text, params, hint)),
            ),
      );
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
      (bunsqlExtraModule ??= import("./bunsql-extra.js")).then((mod) =>
        mod.outcome(config, BunSQL as unknown as OutcomeClient, id, timeout),
      ),
    stream(text, params) {
      return (async function* () {
        const { streamRows } = await (bunsqlExtraModule ??= import("./bunsql-extra.js"));
        yield* streamRows(checkout, text, params);
      })();
    },
    listen(channel, onNotify) {
      return (bunsqlExtraModule ??= import("./bunsql-extra.js")).then((mod) =>
        mod.listen(slot.sql, closed, channel, onNotify),
      );
    },
    stats: () => statsOf(counters, max),
    async close(graceMs = 5_000) {
      closed = true;
      untrack?.();
      await Promise.all([
        closeWithin(slot.sql, graceMs),
        namedPool?.then((named) => named.close(graceMs)),
      ]);
    },
  };
  if (feature !== undefined) {
    (pool as unknown as Record<symbol, unknown>)[Symbol.for("okm.statements")] = {
      report: () => loadNamed().then((named) => named.report()),
      feature,
    };
    untrack = feature.track(() =>
      namedPool === undefined ? Promise.resolve() : namedPool.then((named) => named.close()),
    );
  }
  markPushDriver(pool, 4);
  Object.defineProperty(pool, Symbol.for("okm.driver.entry"), { value: "bun" });
  return stampSearchPath(pool, config.searchPath);
}

export function send(sql: SQL, text: string, params: readonly WireValue[] | undefined): WireQuery {
  try {
    if (params === undefined || params.length === 0) return sql.unsafe(text).raw();
    return sql.unsafe(text, [...params]).raw();
  } catch (error) {
    return (bunClosedModule ??= import("./bun-closed.js")).then((mod) => mod.rejectedClosed(error));
  }
}

function statsOf(counters: Counters, size: number): DriverStats {
  return {
    size,
    idle: Math.max(0, size - counters.reserved - counters.busy),
    inflight: counters.busy + counters.reservedBusy,
    waiting: counters.waiting,
  };
}
