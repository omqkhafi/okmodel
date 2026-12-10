/**
 * `connect` for Bun.sql (`okmodel/pg/bun`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in.
 * This entry runs on Bun. Node cannot load the `bun` import inside the adapter.
 */

import type { DriverPool } from "../../contracts/driver.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import {
  capabilities,
  markClientPool,
  open as openPool,
  type BunSqlConfig,
} from "../../adapters/pg/bunsql.js";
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
import type { SessionContext } from "../session/index.js";
import type { Bounded, ConnectOptions, Connected, Limits, NoLimits } from "../types.js";

armListen(4, () => import("../listen-bun.js").then((mod) => mod.openBunListen));

export { type BunSqlConfig, type BunSqlTls } from "../../adapters/pg/bunsql.js";
export { capabilities } from "../../adapters/pg/bunsql.js";
export { Ssl, type SslConfig, type SslMode, type SslOption } from "../connect-options.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type BunSqlTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type BunSqlConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> &
  Omit<BunSqlConfig, "url" | "timeouts" | "idleTimeoutMs" | "ssl" | "channelBinding"> & {
    readonly ssl?: SslOption;
  };

/** What {@link open} takes. `ssl` is an {@link Ssl} member or `{ mode, ca, cert, key, passphrase }`. */
export type BunSqlOpenOptions = Omit<BunSqlConfig, "ssl" | "channelBinding"> & {
  readonly ssl?: SslOption;
};

/**
 * Opens a Bun.sql pool.
 *
 * `ssl` is an {@link Ssl} member or a closed object. A URL's TLS parameters are
 * read here and passed as the driver's native options.
 *
 * @param config - URL, pool size, and TLS
 * @returns The pool `connect` accepts
 */
export function open(config: BunSqlOpenOptions): DriverPool {
  if (!connectionNeedsWork(config.url, config.ssl)) {
    const pool = openFast(config);
    markClientPool(pool);
    return pool;
  }
  const pool = deferPool(
    loadConnectionUrl().then((mod) => {
      const prepared = mod.prepareConnection(config.url, "bun", config.ssl, undefined);
      const { ssl: _ssl, ...rest } = config;
      const opened = openPool({
        ...rest,
        url: prepared.wire,
        ...(prepared.ssl !== undefined ? { ssl: prepared.ssl } : {}),
        ...(prepared.channelBinding !== undefined
          ? { channelBinding: prepared.channelBinding }
          : {}),
      } as BunSqlConfig);
      markClientPool(opened);
      return opened;
    }),
    capabilities,
    4,
  );
  markClientPool(pool);
  return pool;
}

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
  assertOwnPool("bun", target, options.ssl);
  const primary = stringPrimary(target);
  if (targetNeedsParser(target, options)) {
    if (isTopology(target)) {
      if (typeof options.prepared === "object")
        return Promise.reject(options.prepared.refuseTopology());
      return loadConnectionUrl().then((mod) => {
        mod.assertConnectTls(options);
        const listen = mod.listenFields("bun", options.listen, options.ssl, primary ?? target);
        return target.connect(sessionOf(options, target, primary, listen), open as never);
      }) as Promise<RoutedClient<S, C>>;
    }
    const box = listenSeed(options.listen, options.ssl, target);
    const ready = loadConnectionUrl().then((mod) =>
      mod.openParsed("bun", target, options, startupSearchPath(options), box, (config) => {
        const opened = openPool(config as BunSqlConfig);
        markClientPool(opened);
        return opened;
      }),
    );
    const pool = deferPool(ready, capabilities, 4);
    markClientPool(pool);
    if (typeof options.prepared === "object") {
      Object.defineProperty(pool, Symbol.for("okm.statements"), {
        value: { feature: options.prepared },
      });
    }
    return createClient(
      options.schema,
      pool,
      sessionOf(
        options,
        target,
        primary,
        box === undefined ? {} : { listenUrl: box.url, listenTls: box },
      ),
      !isPool(target),
    );
  }
  const listen = listenConstant("bun", options.ssl, primary ?? target);
  if (isTopology(target)) {
    if (typeof options.prepared === "object")
      return Promise.reject(options.prepared.refuseTopology());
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
      } as BunSqlOpenOptions)
    : target;
  return createClient(options.schema, pool, sessionOf(options, target, primary, listen), owned);
}

function openFast(config: BunSqlOpenOptions): DriverPool {
  const { ssl, ...rest } = config;
  return openPool({
    ...rest,
    ...(ssl !== undefined ? { ssl: sslFor("bun", ssl as SslMode) } : {}),
  } as BunSqlConfig);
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
