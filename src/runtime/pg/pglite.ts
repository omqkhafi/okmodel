/**
 * `connect` for PGlite (`okmodel/pg/pglite`).
 *
 * Opening a database is async. An existing pool is reused and not closed.
 * Closing that client marks the client closed.
 * A `{ primary, replicas }` object loads the topology module. A replica URL is
 * that endpoint's data directory.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { open, seal, type PgliteConfig } from "../../adapters/pg/pglite.js";
import { createClient } from "../client.js";
import { startupSearchPath } from "../namespace.js";
import type { TopologyFeature } from "../../contracts/feature.js";
import {
  LITE,
  LITE_ABSENT,
  assertOwnPool,
  checkConnect,
  isPool,
  isTopology,
  poolConfig,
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

export { open, type PgliteConfig } from "../../adapters/pg/pglite.js";
export { capabilities } from "../../adapters/pg/pglite.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A data directory, a pool from {@link open}, or omitted for memory. */
export type PgliteTarget = string | DriverPool | undefined;

/** Driver options `connect` forwards to {@link open}. */
export type PgliteConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = Omit<ConnectOptions<S, C, D>, "listen"> & Omit<PgliteConfig, "dataDir" | "timeouts" | "max">;

/**
 * Connects one PGlite endpoint, or a primary and its replicas, and returns a client for `schema`.
 *
 * A string, a pool, or an omitted target is one endpoint. A topology loads on
 * demand. Reads use the first healthy replica. A replica `url` is that
 * endpoint's data directory.
 *
 * @typeParam S - Schema
 * @typeParam C - The `session` context. It defaults to the one `schema({ session })` carries
 * @typeParam D - The `limits` literal. It decides which reads need no `limit`
 * @param target - Data directory, existing pool, omitted for memory, or `{ primary, replicas }`
 * @param options - Schema, errors, and logger
 * @returns The client
 */
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(
  target: TopologyFeature,
  options: PgliteConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(
  target: PgliteTarget,
  options: PgliteConnectOptions<S, C, D>,
): Promise<Connected<Bounded<S, D>, C>>;
export async function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
>(
  target: PgliteTarget | TopologyFeature,
  options: PgliteConnectOptions<S, C> & TopologyOptions,
): Promise<Connected<S, C> | RoutedClient<S, C>> {
  checkConnect(options, LITE, LITE_ABSENT);
  assertOwnPool("pglite", target, undefined);
  if (isTopology(target)) {
    return target.connect(options, open) as Promise<RoutedClient<S, C>>;
  }
  const searchPath = isPool(target) ? undefined : startupSearchPath(options);
  const bounds = poolConfig(options);
  const pool = isPool(target)
    ? seal(target)
    : await open({
        ...(target !== undefined ? { dataDir: target } : {}),
        ...(bounds.timeouts !== undefined ? { timeouts: bounds.timeouts } : {}),
        ...(searchPath !== undefined ? { searchPath } : {}),
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      });
  return createClient(options.schema, pool, options, true);
}
