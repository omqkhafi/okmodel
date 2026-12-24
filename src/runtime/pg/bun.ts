/**
 * `connect` for Bun.sql (`okmodel/pg/bun`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in.
 * This entry runs on Bun. Node cannot load the `bun` import inside the adapter.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import {
  acceptOpen,
  capabilities,
  markClientPool,
  open as openPool,
  type BunSqlConfig,
} from "../../adapters/pg/bunsql.js";
import { armListen, createClient } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import type { TopologyFeature } from "../../contracts/feature.js";
import {
  POOLED,
  assertOwnPool,
  checkConnect,
  connectionNeedsWork,
  connectDeferred,
  isPool,
  isTopology,
  openDeferred,
  plainSession,
  poolConfig,
  poolOpenConfig,
  sslFor,
  targetNeedsParser,
  type SslMode,
  type SslOption,
} from "../connect-options.js";
import type { RoutedClient, TopologyOptions } from "../topology.js";
import type { SessionContext } from "../session/index.js";
import type {
  Bounded,
  ConnectOptions,
  Connected,
  Limits,
  NoLimits,
  SchemaSessionOf,
} from "../types.js";

// import-once: allow armListen loader, stored once per adapter
armListen(4, () => import("../listen-bun.js").then((mod) => mod.openBunListen));

export { type BunSqlConfig, type BunSqlTls } from "../../adapters/pg/bunsql.js";
export { capabilities } from "../../adapters/pg/bunsql.js";
export { Ssl, type SslConfig, type SslMode, type SslOption } from "../connect-options.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type BunSqlTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type BunSqlConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> &
  Omit<BunSqlConfig, "url" | "timeouts" | "ssl" | "channelBinding"> & {
    readonly ssl?: SslOption;
  };

/** What {@link open} takes. `ssl` is an {@link Ssl} member or `{ mode, ca, cert, key, passphrase }`. */
export type BunSqlOpenOptions = Omit<BunSqlConfig, "ssl" | "channelBinding"> & {
  readonly ssl?: SslOption;
};

/**
 * Opens a Bun.sql pool.
 *
 * `ssl` is an {@link Ssl} member or a closed object. A URL's TLS parameters are
 * read here and passed as the driver's native options. `idleTimeout` is a
 * duration, the same as `connect()`. An unknown key, including `idleTimeoutMs`,
 * is OKM1120. Bun.sql stores that duration in seconds.
 *
 * @param config - URL, pool size, idle timeout, and TLS
 * @returns The pool `connect` accepts
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export function open(config: BunSqlOpenOptions): DriverPool {
  const ready = poolOpenConfig(config);
  acceptOpen(ready);
  if (!connectionNeedsWork(ready.url, ready.ssl)) {
    const pool = openFast(ready);
    markClientPool(pool);
    return pool;
  }
  return openDeferred(
    "bun",
    4,
    ready,
    capabilities,
    (readyConfig) => openPool(readyConfig as BunSqlConfig),
    markClientPool,
  );
}

/**
 * Connects one Postgres endpoint through Bun.sql, or a primary and its replicas.
 *
 * A string or a pool is one endpoint. A topology loads on demand and the promise
 * resolves to the client. Reads use the first healthy replica.
 *
 * Statements use the unnamed protocol. `prepared: named()` from `okmodel/pg/named` runs key lookups and
 * key writes whose types are proven safe on a second client, and everything else
 * stays unnamed. A primary and replicas do not take `"named"` yet: OKM1120.
 *
 * @typeParam S - Schema
 * @typeParam C - The `session` context. It defaults to the one `schema({ session })` carries
 * @typeParam D - The `limits` literal. It decides which reads need no `limit`
 * @param target - URL, an existing pool, or `{ primary, replicas }`
 * @param options - Schema, errors, logger, and driver options
 * @returns The client. A topology returns a promise. Await `connected` for the dialect check
 */
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(
  target: TopologyFeature,
  options: BunSqlConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(target: BunSqlTarget, options: BunSqlConnectOptions<S, C, D>): Connected<Bounded<S, D>, C>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
>(
  target: BunSqlTarget | TopologyFeature,
  options: BunSqlConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  checkConnect(options, POOLED);
  assertOwnPool("bun", target, options.ssl);
  if (targetNeedsParser(target, options)) {
    if (isTopology(target) && typeof options.prepared === "object") {
      return Promise.reject(options.prepared.refuseTopology());
    }
    return connectDeferred(
      "bun",
      4,
      target,
      options,
      capabilities,
      (ready) => openPool(ready as BunSqlConfig),
      open as never,
      startupSearchPath,
      createClient as never,
      (pool, outer) => {
        markClientPool(pool);
        if (outer && typeof options.prepared === "object") {
          Object.defineProperty(pool, Symbol.for("okm.statements"), {
            value: { feature: options.prepared },
          });
        }
      },
    ) as Connected<S, C> | Promise<RoutedClient<S, C>>;
  }
  const session = plainSession("bun", options, target, options.ssl);
  if (isTopology(target)) {
    if (typeof options.prepared === "object")
      return Promise.reject(options.prepared.refuseTopology());
    return target.connect(
      session as BunSqlConnectOptions<S, C> & TopologyOptions,
      open as never,
    ) as Promise<RoutedClient<S, C>>;
  }
  const owned = !isPool(target);
  const bounds = poolConfig(options);
  const pool = owned
    ? open({
        url: target,
        max: options.max,
        idleTimeout: bounds.idleTimeoutMs,
        timeouts: bounds.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: options.ssl,
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      } as BunSqlOpenOptions)
    : target;
  return createClient(options.schema, pool, session as BunSqlConnectOptions<S, C>, owned);
}

function openFast(config: BunSqlOpenOptions): DriverPool {
  const { ssl, ...rest } = config;
  return openPool({
    ...rest,
    ...(ssl !== undefined ? { ssl: sslFor("bun", ssl as SslMode) } : {}),
  } as BunSqlConfig);
}
