/**
 * `connect` for postgres.js (`okmodel/pg/postgresjs`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in, not
 * by `Register`.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import {
  capabilities,
  acceptOpen,
  open as openPool,
  type PostgresJsConfig,
} from "../../adapters/pg/postgresjs.js";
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
  poolOpenConfig,
  poolConfig,
  sslFor,
  targetNeedsParser,
  type SslMode,
  type SslOption,
} from "../connect-options.js";
import type { RoutedClient, TopologyOptions } from "../topology.js";

// import-once: allow armListen loader, stored once per adapter
armListen(1, () => import("../listen-postgresjs.js").then((mod) => mod.openPostgresJsListen));
import type { SessionContext } from "../session/index.js";
import type {
  Bounded,
  ConnectOptions,
  Connected,
  Limits,
  NoLimits,
  SchemaSessionOf,
} from "../types.js";

export { type PostgresJsConfig } from "../../adapters/pg/postgresjs.js";
export { capabilities } from "../../adapters/pg/postgresjs.js";
export { DriverError } from "../../adapters/error.js";
export { Ssl, type SslConfig, type SslMode, type SslOption } from "../connect-options.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type PostgresTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type PostgresConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> &
  Omit<PostgresJsConfig, "url" | "timeouts" | "ssl" | "channelBinding"> & {
    readonly ssl?: SslOption;
  };

/** What {@link open} takes. `ssl` is an {@link Ssl} member or `{ mode, ca, cert, key, passphrase }`. */
export type PostgresOpenOptions = Omit<PostgresJsConfig, "ssl" | "channelBinding"> & {
  readonly ssl?: SslOption;
};

/**
 * Opens a postgres.js pool.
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
export function open(config: PostgresOpenOptions): DriverPool {
  const ready = poolOpenConfig(config);
  acceptOpen(ready);
  if (!connectionNeedsWork(ready.url, ready.ssl)) return openFast(ready);
  return openDeferred("postgres", 1, ready, capabilities, (readyConfig) =>
    openPool(readyConfig as PostgresJsConfig),
  );
}

/**
 * Connects one Postgres endpoint, or a primary and its replicas, and returns a client for `schema`.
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
  options: PostgresConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(target: PostgresTarget, options: PostgresConnectOptions<S, C, D>): Connected<Bounded<S, D>, C>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
>(
  target: PostgresTarget | TopologyFeature,
  options: PostgresConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  checkConnect(options, POOLED);
  assertOwnPool("postgres", target, options.ssl);
  // A pool opened here runs our own statement first (the server check, or a topology probe), so the
  // driver's type query goes with it. `open()` does not set this: postgres.js never resumes a
  // connection that meets an unknown type while that query is still unanswered.
  // See decision:a-first-call-on-postgres-js-takes-one-connection.
  if (!isPool(target)) options = { ...options, driver: { eager_types: true, ...options.driver } };
  if (targetNeedsParser(target, options)) {
    return connectDeferred(
      "postgres",
      1,
      target,
      options,
      capabilities,
      (ready) => openPool(ready as PostgresJsConfig),
      open as never,
      startupSearchPath,
      createClient as never,
    ) as Connected<S, C> | Promise<RoutedClient<S, C>>;
  }
  const session = plainSession("postgres", options, target, options.ssl);
  if (isTopology(target)) {
    return target.connect(
      session as PostgresConnectOptions<S, C> & TopologyOptions,
      open as never,
    ) as Promise<RoutedClient<S, C>>;
  }
  const owned = !isPool(target);
  const bounds = poolConfig(options);
  const pool = owned
    ? open({
        url: target as string,
        max: options.max,
        idleTimeout: bounds.idleTimeoutMs,
        timeouts: bounds.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: options.ssl,
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      } as PostgresOpenOptions)
    : target;
  return createClient(options.schema, pool, session as PostgresConnectOptions<S, C>, owned);
}

function openFast(config: PostgresOpenOptions): DriverPool {
  const { ssl, ...rest } = config;
  return openPool({
    ...rest,
    ...(ssl !== undefined ? { ssl: sslFor("postgres", ssl as SslMode) } : {}),
  } as PostgresJsConfig);
}
