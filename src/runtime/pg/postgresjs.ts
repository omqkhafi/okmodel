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
import type { RoutedClient, TopologyInput, TopologyOptions } from "../topology.js";

armListen(1, () => import("../listen-postgresjs.js").then((mod) => mod.openPostgresJsListen));
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

export { open, type PostgresJsConfig } from "../../adapters/pg/postgresjs.js";
export { capabilities, hasCapability, readCapability } from "../../adapters/pg/postgresjs.js";
export { DriverError } from "../../adapters/error.js";

/** A connection string or a pool from {@link open}. */
export type PostgresTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type PostgresConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> & Omit<PostgresJsConfig, "url"> & TopologyOptions;

/**
 * Connects one Postgres endpoint, or a primary and its replicas, and returns a client for `schema`.
 *
 * A string or a pool is one endpoint. A topology loads on demand and the promise
 * resolves to the client. Reads use the first healthy replica.
 *
 * Named prepared statements are off unless `prepared` is `"named"`.
 * `prepared: "named"` is not for transaction-mode poolers.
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
  target: TopologyInput,
  options: PostgresConnectOptions<S, C, D>,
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
  target: PostgresTarget | TopologyInput,
  options: PostgresConnectOptions<S, C>,
): Connected<S, C> | Promise<RoutedClient<S, C>> {
  if (typeof target === "object" && !isPool(target)) {
    return import("../topology.js").then((mod) => mod.default(target, options, open as never));
  }
  const owned = !isPool(target);
  const pool = owned
    ? open({
        url: target as string,
        max: options.max,
        idleTimeoutMs: options.idleTimeoutMs,
        timeouts: options.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: options.ssl,
      } as PostgresJsConfig)
    : target;
  return createClient(options.schema, pool, withListenUrl(options, target), owned);
}

function isPool(target: PostgresTarget | TopologyInput): target is DriverPool {
  return typeof target === "object" && "execute" in target && "capabilities" in target;
}
