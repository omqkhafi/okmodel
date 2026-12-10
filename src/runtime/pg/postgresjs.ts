/**
 * `connect` for postgres.js (`okmodel/pg/postgresjs`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in, not
 * by `Register`.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { open, type PostgresJsConfig } from "../../adapters/pg/postgresjs.js";
import { armListen, createClient, withListenUrl } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import type { TopologyFeature } from "../../contracts/feature.js";
import {
  POOLED,
  checkConnect,
  isPool,
  isTopology,
  poolConfig,
  sslFor,
  type SslMode,
} from "../connect-options.js";
import type { RoutedClient, TopologyOptions } from "../topology.js";

armListen(1, () => import("../listen-postgresjs.js").then((mod) => mod.openPostgresJsListen));
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

export { open, type PostgresJsConfig } from "../../adapters/pg/postgresjs.js";
export { capabilities } from "../../adapters/pg/postgresjs.js";
export { DriverError } from "../../adapters/error.js";
export { Ssl, type SslMode } from "../connect-options.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type PostgresTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type PostgresConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> &
  Omit<PostgresJsConfig, "url" | "timeouts" | "idleTimeoutMs" | "ssl"> & {
    readonly ssl?: SslMode;
  };

/**
 * Connects one Postgres endpoint, or a primary and its replicas, and returns a client for `schema`.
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
  options: PostgresConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
  const D extends Limits = NoLimits,
>(target: PostgresTarget, options: PostgresConnectOptions<S, C, D>): Connected<Bounded<S, D>, C>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = undefined,
>(
  target: PostgresTarget | TopologyFeature,
  options: PostgresConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  checkConnect(options, POOLED);
  const ready =
    options.ssl === undefined ? options : { ...options, ssl: sslFor("postgres", options.ssl) };
  if (isTopology(target)) {
    return target.connect(ready as typeof options, open) as Promise<RoutedClient<S, C>>;
  }
  const owned = !isPool(target);
  const bounds = poolConfig(options);
  const pool = owned
    ? open({
        url: target as string,
        max: options.max,
        idleTimeoutMs: bounds.idleTimeoutMs,
        timeouts: bounds.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: ready.ssl,
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      } as PostgresJsConfig)
    : target;
  return createClient(options.schema, pool, withListenUrl(options, target), owned);
}
