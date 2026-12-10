/**
 * `connect` for node-postgres (`okmodel/pg/pg`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in, not
 * by `Register`.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { open, type NodePostgresConfig } from "../../adapters/pg/nodepostgres.js";
import { createClient, registerListenDriver, withListenUrl } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import { openPgListen } from "../listen-pg.js";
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

registerListenDriver(2, openPgListen);
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

export { open, type NodePostgresConfig } from "../../adapters/pg/nodepostgres.js";
export { capabilities, hasCapability, readCapability } from "../../adapters/pg/nodepostgres.js";
export { DriverError } from "../../adapters/error.js";
export { Ssl, type SslMode } from "../connect-options.js";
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
    readonly ssl?: SslMode;
  };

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
  const ready =
    options.ssl === undefined ? options : { ...options, ssl: sslFor("pg", options.ssl) };
  if (isTopology(target)) {
    return target.connect(ready as typeof options, open) as Promise<RoutedClient<S, C>>;
  }
  const owned = !isPool(target);
  const bounds = poolConfig(options);
  const pool = isPool(target)
    ? target
    : open({
        url: target,
        max: options.max,
        idleTimeoutMs: bounds.idleTimeoutMs,
        timeouts: bounds.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: ready.ssl,
      } as NodePostgresConfig);
  return createClient(options.schema, pool, withListenUrl(options, target), owned);
}
