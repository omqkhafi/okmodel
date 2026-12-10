/**
 * `connect` for Bun.sql (`okmodel/pg/bun`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in.
 * This entry runs on Bun. Node cannot load the `bun` import inside the adapter.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { markClientPool, open, type BunSqlConfig } from "../../adapters/pg/bunsql.js";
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
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

armListen(4, () => import("../listen-bun.js").then((mod) => mod.openBunListen));

export { open, type BunSqlConfig, type BunSqlTls } from "../../adapters/pg/bunsql.js";
export { capabilities, hasCapability, readCapability } from "../../adapters/pg/bunsql.js";
export { DriverError } from "../../adapters/error.js";
export { Ssl, type SslMode } from "../connect-options.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type BunSqlTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type BunSqlConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> &
  Omit<BunSqlConfig, "url" | "timeouts" | "idleTimeoutMs" | "ssl"> & {
    readonly ssl?: SslMode;
  };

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
  const ready =
    options.ssl === undefined ? options : { ...options, ssl: sslFor("bun", options.ssl) };
  if (isTopology(target)) {
    if (typeof options.prepared === "object")
      return Promise.reject(options.prepared.refuseTopology());
    return target.connect(
      ready as typeof options,
      ((config: BunSqlConfig) => {
        const pool = open(config);
        markClientPool(pool);
        return pool;
      }) as never,
    ) as Promise<RoutedClient<S, C>>;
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
      } as BunSqlConfig);
  if (!isPool(target)) markClientPool(pool);
  return createClient(options.schema, pool, withListenUrl(options, target), owned);
}
