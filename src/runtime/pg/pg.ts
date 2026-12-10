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
  deferPool,
  isPool,
  isTopology,
  listenConstant,
  listenSeed,
  loadConnectionUrl,
  poolConfig,
  sslFor,
  targetNeedsParser,
  type SslMode,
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
  if (!connectionNeedsWork(config.url, config.ssl)) return openFast(config);
  return deferPool(
    loadConnectionUrl().then((mod) => {
      const prepared = mod.prepareConnection(config.url, "pg", config.ssl, undefined);
      const { ssl: _ssl, ...rest } = config;
      return openPool({
        ...rest,
        url: prepared.wire,
        ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
      } as NodePostgresConfig);
    }),
    capabilities,
    2,
  );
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
  if (targetNeedsParser(target, options)) {
    if (isTopology(target)) {
      return loadConnectionUrl().then((mod) => {
        mod.assertConnectTls(options);
        const listen = mod.listenFields("pg", options.listen, options.ssl, primary ?? target);
        return target.connect(sessionOf(options, target, primary, listen), open as never);
      }) as Promise<RoutedClient<S, C>>;
    }
    const box = listenSeed(options.listen, options.ssl, target);
    const ready = loadConnectionUrl().then((mod) =>
      mod.openParsed("pg", target, options, startupSearchPath(options), box, (config) =>
        openPool(config as NodePostgresConfig),
      ),
    );
    return createClient(
      options.schema,
      deferPool(ready, capabilities, 2),
      sessionOf(
        options,
        target,
        primary,
        box === undefined ? {} : { listenUrl: box.url, listenTls: box },
      ),
      !isPool(target),
    );
  }
  const listen = listenConstant("pg", options.ssl, primary ?? target);
  if (isTopology(target)) {
    return target.connect(sessionOf(options, target, primary, listen), open as never) as Promise<
      RoutedClient<S, C>
    >;
  }
  const owned = !isPool(target);
  const bounds = poolConfig(options);
  const pool = owned
    ? open({
        url: target,
        max: options.max,
        idleTimeoutMs: bounds.idleTimeoutMs,
        timeouts: bounds.timeouts,
        prepared: options.prepared,
        searchPath: startupSearchPath(options),
        ssl: options.ssl,
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      } as NodePostgresOpenOptions)
    : target;
  return createClient(options.schema, pool, sessionOf(options, target, primary, listen), owned);
}

function openFast(config: NodePostgresOpenOptions): DriverPool {
  const { ssl, ...rest } = config;
  return openPool({
    ...rest,
    ...(ssl !== undefined ? { ssl: sslFor("pg", ssl as SslMode) } : {}),
  } as NodePostgresConfig);
}

function sessionOf<T extends object>(
  options: T,
  target: unknown,
  primary: string | undefined,
  listen: {
    readonly listenUrl?: string;
    readonly listenTls?: { readonly url: string; readonly ssl?: unknown };
  },
): T {
  return {
    ...options,
    ...(typeof target === "string" ? { targetUrl: target } : {}),
    ...(primary !== undefined ? { targetUrl: primary } : {}),
    ...(listen.listenUrl !== undefined ? { listenUrl: listen.listenUrl } : {}),
    ...(listen.listenTls !== undefined ? { listenTls: listen.listenTls } : {}),
  } as T;
}

/** The primary URL of a topology target, when `connect` was given one. */
function stringPrimary(target: unknown): string | undefined {
  if (typeof target !== "object" || target === null || !("primary" in target)) return undefined;
  const primary = (target as { readonly primary?: unknown }).primary;
  return typeof primary === "string" ? primary : undefined;
}
