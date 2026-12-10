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

armListen(1, () => import("../listen-postgresjs.js").then((mod) => mod.openPostgresJsListen));
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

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
  Omit<PostgresJsConfig, "url" | "timeouts" | "idleTimeoutMs" | "ssl" | "channelBinding"> & {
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
 * read here and passed as the driver's native options.
 *
 * @param config - URL, pool size, and TLS
 * @returns The pool `connect` accepts
 */
export function open(config: PostgresOpenOptions): DriverPool {
  if (!connectionNeedsWork(config.url, config.ssl)) return openFast(config);
  return deferPool(
    loadConnectionUrl().then((mod) => {
      const prepared = mod.prepareConnection(config.url, "postgres", config.ssl, undefined);
      const { ssl: _ssl, ...rest } = config;
      return openPool({
        ...rest,
        url: prepared.wire,
        ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
        ...(prepared.channelBinding !== undefined
          ? { channelBinding: prepared.channelBinding }
          : {}),
      } as PostgresJsConfig);
    }),
    capabilities,
    1,
  );
}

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
  assertOwnPool("postgres", target, options.ssl);
  const primary = stringPrimary(target);
  if (targetNeedsParser(target, options)) {
    if (isTopology(target)) {
      return loadConnectionUrl().then((mod) => {
        mod.assertConnectTls(options);
        const listen = mod.listenFields("postgres", options.listen, options.ssl, primary ?? target);
        return target.connect(sessionOf(options, target, primary, listen), open as never);
      }) as Promise<RoutedClient<S, C>>;
    }
    const box = listenSeed(options.listen, options.ssl, target);
    const ready = loadConnectionUrl().then((mod) =>
      mod.openParsed("postgres", target, options, startupSearchPath(options), box, (config) =>
        openPool(config as PostgresJsConfig),
      ),
    );
    return createClient(
      options.schema,
      deferPool(ready, capabilities, 1),
      sessionOf(
        options,
        target,
        primary,
        box === undefined ? {} : { listenUrl: box.url, listenTls: box },
      ),
      !isPool(target),
    );
  }
  const listen = listenConstant("postgres", options.ssl, primary ?? target);
  if (isTopology(target)) {
    return target.connect(sessionOf(options, target, primary, listen), open as never) as Promise<
      RoutedClient<S, C>
    >;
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
        ssl: options.ssl,
        ...(options.driver !== undefined ? { driver: options.driver } : {}),
      } as PostgresOpenOptions)
    : target;
  return createClient(options.schema, pool, sessionOf(options, target, primary, listen), owned);
}

function openFast(config: PostgresOpenOptions): DriverPool {
  const { ssl, ...rest } = config;
  return openPool({
    ...rest,
    ...(ssl !== undefined ? { ssl: sslFor("postgres", ssl as SslMode) } : {}),
  } as PostgresJsConfig);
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
