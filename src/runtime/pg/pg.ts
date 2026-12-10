/**
 * `connect` for node-postgres (`okmodel/pg/pg`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in, not
 * by `Register`.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { open as openPool, type NodePostgresConfig } from "../../adapters/pg/nodepostgres.js";
import { createClient, registerListenDriver } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import { openPgListen } from "../listen-pg.js";
import type { TopologyFeature } from "../../contracts/feature.js";
import {
  POOLED,
  assertOwnPool,
  checkConnect,
  isPool,
  isTopology,
  listenFields,
  mapConnection,
  poolConfig,
  type SslOption,
} from "../connect-options.js";
import type { RoutedClient, TopologyOptions } from "../topology.js";

registerListenDriver(2, openPgListen);
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

export { type NodePostgresConfig } from "../../adapters/pg/nodepostgres.js";
export { capabilities } from "../../adapters/pg/nodepostgres.js";
export { Ssl, type SslConfig, type SslMode, type SslOption } from "../connect-options.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type NodePostgresTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type NodePostgresConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> &
  Omit<NodePostgresConfig, "url" | "timeouts" | "idleTimeoutMs" | "ssl"> & {
    readonly ssl?: SslOption;
  };

/** What {@link open} takes. `ssl` is an {@link Ssl} member or `{ mode, ca, cert, key, passphrase }`. */
export type NodePostgresOpenOptions = Omit<NodePostgresConfig, "ssl"> & {
  readonly ssl?: SslOption;
};

/**
 * Opens a node-postgres pool.
 *
 * `ssl` is an {@link Ssl} member or a closed object. A URL's TLS parameters are
 * read here and passed as the driver's native options.
 *
 * @param config - URL, pool size, and TLS
 * @returns The pool `connect` accepts
 */
export function open(config: NodePostgresOpenOptions): DriverPool {
  return openMapped(config);
}

/**
 * Connects one Postgres endpoint through node-postgres, or a primary and its replicas.
 *
 * A string or a pool is one endpoint. A topology loads on demand and the promise
 * resolves to the client. Reads use the first healthy replica.
 *
 * Named prepared statements are off unless `prepared` is `"named"`.
 * `prepared: named()` is not for transaction-mode poolers.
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
  options: NodePostgresConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
  const D extends Limits = NoLimits,
>(
  target: NodePostgresTarget,
  options: NodePostgresConnectOptions<S, C, D>,
): Connected<Bounded<S, D>, C>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
>(
  target: NodePostgresTarget | TopologyFeature,
  options: NodePostgresConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  checkConnect(options, POOLED);
  assertOwnPool("pg", target, options.ssl);
  const primary = stringPrimary(target);
  const listen = listenFields(
    import.meta.url,
    "pg",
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
    return target.connect(session, openMapped as never) as Promise<RoutedClient<S, C>>;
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
      } as NodePostgresOpenOptions);
  return createClient(options.schema, pool, session, owned);
}

/** Maps `ssl` and the URL, then opens the pool. */
function openMapped(config: NodePostgresOpenOptions): DriverPool {
  const prepared = mapConnection(import.meta.url, "pg", config.url, config.ssl);
  const { ssl: _ssl, ...rest } = config;
  return openPool({
    ...rest,
    url: prepared.url,
    ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
  } as NodePostgresConfig);
}

/** The primary URL of a topology target, when `connect` was given one. */
function stringPrimary(target: unknown): string | undefined {
  if (typeof target !== "object" || target === null || !("primary" in target)) return undefined;
  const primary = (target as { readonly primary?: unknown }).primary;
  return typeof primary === "string" ? primary : undefined;
}
