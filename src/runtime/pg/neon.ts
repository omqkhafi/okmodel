/**
 * `connect` for Neon (`okmodel/pg/neon`).
 *
 * A string or an existing pool is one endpoint. A `{ primary, replicas }` object
 * loads the topology module. The client is typed by the schema passed in.
 * `transport` is `Neon.ws` (the default) or `Neon.http`.
 */

import type { DriverPool } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";
import { readTag } from "../../contracts/option.js";
import type { QuerySchema } from "../../dialects/pg/model.js";
import { rejectClosed } from "../../adapters/failure.js";
import { Neon, neonTransport, open, openReplica, type NeonConfig } from "../../adapters/pg/neon.js";
import { createClient } from "../client.js";
import { cannotResolve } from "../tx-outcome.js";
import { recordedNamespace, startupSearchPath } from "../namespace.js";
import type { TopologyFeature } from "../../contracts/feature.js";
import {
  NEON,
  assertOwnPool,
  checkConnect,
  connectionNeedsWork,
  isPool,
  isTopology,
  poolConfig,
  type SslOption,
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
import { requireDuration, type Duration } from "../../contracts/option.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let namespaceHttpModule: Promise<typeof import("../namespace-http.js")> | undefined;
let neonStartupModule: Promise<typeof import("./neon-startup.js")> | undefined;
let connectionUrlModule: Promise<typeof import("../connection-url.js")> | undefined;
let errorsModule: Promise<typeof import("../../dialects/pg/errors.js")> | undefined;
let withinModule: Promise<typeof import("../../contracts/within.js")> | undefined;

export {
  Neon,
  neonTransport,
  open,
  type NeonConfig,
  type NeonTransport,
} from "../../adapters/pg/neon.js";
export { capabilities, httpCapabilities } from "../../adapters/pg/neon.js";
export { LostCommit, type LostCommitMode } from "../tx-outcome.js";

/** A connection string or a pool from {@link open}. */
export type NeonTarget = string | DriverPool;

/** Driver options `connect` forwards to {@link open}. */
export type NeonConnectOptions<
  S extends QuerySchema,
  C = undefined,
  D extends Limits = Limits,
> = ConnectOptions<S, C, D> & Omit<NeonConfig, "url" | "timeouts">;

/**
 * Connects one Neon endpoint, or a primary and its replicas.
 *
 * A string or a pool is one endpoint. A topology loads on demand and the promise
 * resolves to the client. Reads use the first healthy replica.
 *
 * `Neon.ws` is the default. Interactive `tx()` needs it. `Neon.http`
 * is one-shot HTTP: `batch()` is atomic and the returned client has no `tx`.
 *
 * Named prepared statements are off unless `prepared` is `"named"`.
 * `prepared: named()` behind a transaction-mode pooler needs `max_prepared_statements` above 0, or it turns itself off.
 *
 * @typeParam S - Schema
 * @typeParam C - The `session` context. It defaults to the one `schema({ session })` carries
 * @typeParam D - The `limits` literal. It decides which reads need no `limit`
 * `timeout` and `signal` bound only the read-only startup check, not later calls.
 * A positive `timeout` that elapses is kind `timeout`. An aborted `signal` is kind
 * `cancelled`. A later call takes its own `timeout`.
 *
 * @param target - URL, an existing pool, or `{ primary, replicas }`
 * @param options - Schema, transport, errors, logger, and driver options
 * @returns The client. A topology returns a promise. Await `connected` for the dialect check
 */
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(
  target: TopologyFeature,
  options: NeonConnectOptions<S, C, D> & TopologyOptions,
): Promise<RoutedClient<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(
  target: NeonTarget,
  options: NeonConnectOptions<S, C, D> & { readonly transport: (typeof Neon)["http"] },
): Promise<Omit<Connected<Bounded<S, D>, C>, "tx">>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
  const D extends Limits = NoLimits,
>(target: NeonTarget, options: NeonConnectOptions<S, C, D>): Promise<Connected<Bounded<S, D>, C>>;
export function connect<
  const S extends QuerySchema,
  const C extends SessionContext | undefined = SchemaSessionOf<S>,
>(
  target: NeonTarget | TopologyFeature,
  options: NeonConnectOptions<S, C> & TopologyOptions,
): Promise<Connected<S, C> | RoutedClient<S, C>> {
  // `mode` was renamed to `transport`. Named before the key check, so the fix is Neon.http.
  if (typeof options === "object" && options !== null && "mode" in options) {
    return Promise.reject(
      new OkmError(
        "OKM1120",
        "connect() does not accept the option `mode`. Did you mean `transport`?",
        {
          fix: {
            summary: 'Pass transport: Neon.http or Neon.ws from "okmodel/pg/neon".',
            suggestion: "transport",
          },
        },
      ),
    );
  }
  checkConnect(options, NEON);
  assertOwnPool("neon", target, undefined);
  const http = neonTransport(options.transport) === "http";
  // Neon has no way to ask the server about a COMMIT. Refused before a socket opens.
  const tx = options.tx;
  if (tx !== undefined && "outcome" in tx) {
    return Promise.reject(
      new OkmError(
        "OKM1120",
        "connect({ tx }) does not accept the option `outcome`. Did you mean `onLostCommit`?",
        {
          fix: {
            summary:
              'Pass onLostCommit: LostCommit.resolve or LostCommit.unknown. LostCommit is exported from "okmodel/pg/neon".',
            suggestion: "onLostCommit",
          },
        },
      ),
    );
  }
  if (readTag(tx?.onLostCommit, "~lost", ["resolve", "unknown"] as const) === "resolve") {
    return Promise.reject(cannotResolve(http ? "Neon (HTTP)" : "Neon (WebSocket)"));
  }
  const namespace =
    isPool(target) || !http || options.searchPath !== undefined
      ? "public"
      : recordedNamespace(options.catalogDir);
  if (namespace !== "public") {
    return (namespaceHttpModule ??= import("../namespace-http.js")).then((mod) =>
      Promise.reject(mod.httpNamespaceRefusal(namespace)),
    );
  }
  const listened = listenChoice(options.listen);
  const session = {
    ...options,
    ...(typeof target === "string" ? { targetUrl: target } : {}),
    ...(listened.url !== undefined ? { listenUrl: listened.url } : {}),
  };
  const listenCheck =
    listened.url !== undefined &&
    (listened.ssl !== undefined || connectionNeedsWork(listened.url, listened.ssl))
      ? wire(listened.url, listened.ssl, http).then(() => undefined)
      : Promise.resolve(undefined);
  if (isTopology(target)) {
    return listenCheck.then(
      () =>
        target.connect(session, ((
          config: NeonConfig & { readonly role?: "primary" | "replica"; readonly ssl?: unknown },
        ) =>
          wire(config.url, config.ssl, http).then((url) => {
            const fields = {
              url,
              transport: options.transport,
              max: config.max,
              idleTimeout: config.idleTimeout,
              timeouts: config.timeouts,
              prepared: config.prepared,
              searchPath: config.searchPath,
              ...(config.driver !== undefined ? { driver: config.driver } : {}),
            } as NeonConfig;
            // A replica that cannot be warmed stays a pool. The primary still rejects.
            if (config.role === "replica") return openReplica(fields);
            return open(fields).catch(mapOpenFailure);
          })) as never) as Promise<RoutedClient<S, C>>,
    );
  }
  const openedUrl = listenCheck.then(() =>
    typeof target === "string" ? wire(target, undefined, http) : Promise.resolve(undefined),
  );
  return openedUrl.then((url) => {
    if (typeof target === "string" && boundsStartup(options)) {
      return (neonStartupModule ??= import("./neon-startup.js")).then((mod) =>
        mod.connectBounded(url ?? target, session as NeonConnectOptions<S, C>),
      );
    }
    const owned = !isPool(target);
    const bounds = poolConfig(options);
    const opened = isPool(target)
      ? Promise.resolve(target)
      : open({
          url: url ?? (target as string),
          transport: options.transport,
          max: options.max,
          idleTimeout: bounds.idleTimeoutMs,
          timeouts: bounds.timeouts,
          prepared: options.prepared,
          searchPath: startupSearchPath(options),
          ...(options.driver !== undefined ? { driver: options.driver } : {}),
        } as NeonConfig);
    return opened.then(
      (pool) =>
        owned
          ? admitCheck(pool, session as NeonConnectOptions<S, C>)
          : createClient(options.schema, pool, session, false),
      mapOpenFailure,
    );
  });
}

/**
 * Reads one Neon URL. `ssl` is refused. `sslmode=disable` and `sslrootcert` are refused.
 *
 * A URL with no query is returned as written. The module loads only when there is a query.
 *
 * @param url - Connection URL
 * @param ssl - `ssl` from a replica or from `listen`
 * @param http - `Neon.http` refuses `application_name` and `options`
 * @returns The URL the driver opens
 */
function wire(url: string, ssl: unknown, http: boolean): Promise<string> {
  if (ssl === undefined && !connectionNeedsWork(url, undefined)) return Promise.resolve(url);
  return (connectionUrlModule ??= import("../connection-url.js")).then(
    (mod) =>
      mod.prepareConnection(
        url,
        http ? "neon-http" : "neon-ws",
        ssl as SslOption | undefined,
        undefined,
      ).wire,
  );
}

/** `listen` as a URL, and its `ssl` when the caller passed an object. */
function listenChoice(listen: unknown): { readonly url?: string; readonly ssl?: unknown } {
  if (typeof listen === "string") return { url: listen };
  if (typeof listen === "object" && listen !== null && "url" in listen) {
    const record = listen as { readonly url?: unknown; readonly ssl?: unknown };
    return {
      ...(typeof record.url === "string" ? { url: record.url } : {}),
      ...(record.ssl !== undefined ? { ssl: record.ssl } : {}),
    };
  }
  return {};
}

/**
 * Reports whether `connect` must race the startup check.
 *
 * A positive `timeout` or any `signal` loads that path. `timeout: 0` stays on
 * the shared execute path, which already fails at once as kind `timeout`.
 *
 * @param options - Connect options
 * @returns True when the check is bounded
 */
function boundsStartup(options: {
  readonly signal?: AbortSignal;
  readonly timeout?: Duration;
}): boolean {
  if (options.signal !== undefined) return true;
  if (options.timeout === undefined) return false;
  return requireDuration(options.timeout, "connect()", "timeout") > 0;
}

/**
 * A WebSocket `open` failure is an {@link OkmError}, as a query failure is.
 *
 * The adapter throws a `DriverError`. The kind is decided with the other drivers.
 *
 * @param error - Rejection from {@link open}
 * @returns A rejected promise
 */
function mapOpenFailure(error: unknown): Promise<never> {
  return (errorsModule ??= import("../../dialects/pg/errors.js")).then((mod) =>
    Promise.reject(mod.mapPostgresError(error)),
  );
}

/**
 * Builds a client whose `close()` lets a pending startup check finish.
 *
 * Every call waits for `connected`, so only the check reaches the pool while it
 * runs. After `close()`, a call is OKM1120 whether or not the check had settled.
 *
 * @param pool - The pool `connect` opened
 * @param options - Connect options
 * @returns The client
 */
function admitCheck<S extends QuerySchema, C extends SessionContext | undefined>(
  pool: DriverPool,
  options: NeonConnectOptions<S, C> & TopologyOptions,
): Connected<S, C> {
  let checking = true;
  let shut = false;
  let settled: Promise<void> | undefined;
  const refused = (): Promise<never> | undefined =>
    shut && !checking ? rejectClosed() : undefined;
  const client = createClient(
    options.schema,
    {
      ...pool,
      execute: (text, params, call) => refused() ?? pool.execute(text, params, call),
      batch: (statements, call) => refused() ?? pool.batch(statements, call),
      ...(pool.reserve !== undefined ? { reserve: () => refused() ?? pool.reserve!() } : {}),
      async close(graceMs?: number) {
        shut = true;
        const { closeAfterCheck } = await (withinModule ??= import("../../contracts/within.js"));
        await closeAfterCheck(settled!, graceMs, (ms) =>
          (pool as { close(graceMs?: number): Promise<void> }).close(ms),
        );
      },
    },
    options,
    true,
  );
  const done = (): void => {
    checking = false;
  };
  settled = client.connected.then(done, done);
  return client as unknown as Connected<S, C>;
}
