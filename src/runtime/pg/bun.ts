/**
 * `connect` for Bun.sql (`okmodel/pg/bun`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in.
 * This entry runs on Bun. Node cannot load the `bun` import inside the adapter.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { markClientPool, open as openPool, type BunSqlConfig } from "../../adapters/pg/bunsql.js";
import { armListen, createClient } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import type { TopologyFeature } from "../../contracts/feature.js";
import {
  POOLED,
  checkConnect,
  isPool,
  isTopology,
  assertOwnPool,
  listenFields,
  mapConnection,
  poolConfig,
  type SslOption,
} from "../connect-options.js";
import type { RoutedClient, TopologyOptions } from "../topology.js";
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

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
  Omit<BunSqlConfig, "url" | "timeouts" | "idleTimeoutMs" | "ssl" | "channelBinding"> & {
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
 * read here and passed as the driver's native options.
 *
 * @param config - URL, pool size, and TLS
 * @returns The pool `connect` accepts
 */
export function open(config: BunSqlOpenOptions): DriverPool {
  const pool = openMapped(config);
  markClientPool(pool);
  return pool;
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
 * @typeParam C - The `session` context
 * @typeParam D - The `limits` literal. It decides which reads need no `limit`
 * @param target - URL, an existing pool, or `{ primary, replicas }`
 * @param options - Schema, errors, logger, and driver options
 * @returns The client. A topology returns a promise. Await `connected` for the dialect check
 */
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
  const D extends Limits = NoLimits,
>(
  target: TopologyFeature,
  options: BunSqlConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
  const D extends Limits = NoLimits,
>(target: BunSqlTarget, options: BunSqlConnectOptions<S, C, D>): Connected<Bounded<S, D>, C>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
>(
  target: BunSqlTarget | TopologyFeature,
  options: BunSqlConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  checkConnect(options, POOLED);
  assertOwnPool("bun", target, options.ssl);
  const primary = stringPrimary(target);
  const listen = listenFields(
    import.meta.url,
    "bun",
    options.listen,
    options.ssl,
    primary ?? target,
  );
  const session = {
    ...options,
    ...(typeof target === "string" ? { targetUrl: target } : {}),
    ...(primary !== undefined ? { targetUrl: primary } : {}),
    ...(listen.listenUrl !== undefined ? { listenUrl: listen.listenUrl } : {}),
    ...(listen.listenTls !== undefined ? { listenTls: listen.listenTls } : {}),
  };
  if (isTopology(target)) {
    if (typeof options.prepared === "object")
      return Promise.reject(options.prepared.refuseTopology());
    return target.connect(session, ((config: BunSqlOpenOptions) => {
      const pool = openMapped(config);
      markClientPool(pool);
      return pool;
    }) as never) as Promise<RoutedClient<S, C>>;
  }
  const owned = !isPool(target);
  const bounds = poolConfig(options);
  const pool = isPool(target)
    ? target
    : openMapped({
        url: target,
        max: options.max,
        idleTimeoutMs: bounds.idleTimeoutMs,
        timeouts: bounds.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: options.ssl,
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      } as BunSqlOpenOptions);
  if (!isPool(target)) markClientPool(pool);
  return createClient(options.schema, pool, session, owned);
}

/** Maps `ssl` and the URL, then opens the pool. */
function openMapped(config: BunSqlOpenOptions): DriverPool {
  const prepared = mapConnection(import.meta.url, "bun", config.url, config.ssl);
  const { ssl: _ssl, ...rest } = config;
  return openPool({
    ...rest,
    url: prepared.url,
    ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
    ...(prepared.channelBinding !== undefined ? { channelBinding: prepared.channelBinding } : {}),
  } as BunSqlConfig);
}

/** The primary URL of a topology target, when `connect` was given one. */
function stringPrimary(target: unknown): string | undefined {
  if (typeof target !== "object" || target === null || !("primary" in target)) return undefined;
  const primary = (target as { readonly primary?: unknown }).primary;
  return typeof primary === "string" ? primary : undefined;
}
