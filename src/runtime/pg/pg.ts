/**
 * `connect` for node-postgres (`okmodel/pg/pg`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in, not
 * by `Register`.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import {
  acceptOpen,
  capabilities,
  open as openPool,
  type NodePostgresConfig,
} from "../../adapters/pg/nodepostgres.js";
import { createClient, registerListenDriver } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import { openPgListen } from "../listen-pg.js";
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

registerListenDriver(2, openPgListen);
import type { SessionContext } from "../session/index.js";
import type {
  Bounded,
  ConnectOptions,
  Connected,
  Limits,
  NoLimits,
  SchemaSessionOf,
} from "../types.js";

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
  Omit<NodePostgresConfig, "url" | "timeouts" | "ssl"> & {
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
 * read here and passed as the driver's native options. `idleTimeout` is a
 * duration, the same as `connect()`. An unknown key, including `idleTimeoutMs`,
 * is OKM1120.
 *
 * @param config - URL, pool size, idle timeout, and TLS
 * @returns The pool `connect` accepts
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export function open(config: NodePostgresOpenOptions): DriverPool {
  const ready = poolOpenConfig(config);
  acceptOpen(ready);
  if (!connectionNeedsWork(ready.url, ready.ssl)) return openFast(ready);
  return openDeferred("pg", 2, ready, capabilities, (readyConfig) =>
    openPool(readyConfig as NodePostgresConfig),
  );
}

/**
 * Connects one Postgres endpoint through node-postgres, or a primary and its replicas.
 *
 * A string or a pool is one endpoint. A topology loads on demand and the promise
 * resolves to the client. Reads use the first healthy replica.
 *
 * Named prepared statements are off unless `prepared` is `"named"`.
 * `prepared: named()` behind a transaction-mode pooler needs `max_prepared_statements` above 0, or it turns itself off.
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
  options: NodePostgresConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(
  target: NodePostgresTarget,
  options: NodePostgresConnectOptions<S, C, D>,
): Connected<Bounded<S, D>, C>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
>(
  target: NodePostgresTarget | TopologyFeature,
  options: NodePostgresConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  checkConnect(options, POOLED);
  assertOwnPool("pg", target, options.ssl);
  if (targetNeedsParser(target, options)) {
    return connectDeferred(
      "pg",
      2,
      target,
      options,
      capabilities,
      (ready) => openPool(ready as NodePostgresConfig),
      open as never,
      startupSearchPath,
      createClient as never,
    ) as Connected<S, C> | Promise<RoutedClient<S, C>>;
  }
  const session = plainSession("pg", options, target, options.ssl);
  if (isTopology(target)) {
    return target.connect(
      session as NodePostgresConnectOptions<S, C> & TopologyOptions,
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
      } as NodePostgresOpenOptions)
    : target;
  return createClient(options.schema, pool, session as NodePostgresConnectOptions<S, C>, owned);
}

function openFast(config: NodePostgresOpenOptions): DriverPool {
  const { ssl, ...rest } = config;
  return openPool({
    ...rest,
    ...(ssl !== undefined ? { ssl: sslFor("pg", ssl as SslMode) } : {}),
  } as NodePostgresConfig);
}
