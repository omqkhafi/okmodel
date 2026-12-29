/**
 * Primary and replica endpoints (spec §15.1).
 *
 * The value `topology()` carries this module, so `connect` never imports it. The
 * string and pool paths load none of it. An automatic read chooses among eligible
 * replicas. One watermark on this handle covers the root, `for()`, `unscoped()`,
 * `route()`, and `reserve()`.
 */

import { isConnectionErrno, isConnectionSqlstate } from "../contracts/connection.js";
import type {
  DriverConnection,
  DriverPool,
  DriverStats,
  DriverTimeouts,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../contracts/driver.js";
import { closedClient } from "../contracts/closed-client.js";
import { OkmError } from "../contracts/error.js";
import type { NamedFeature } from "../contracts/feature.js";
import {
  closedKeys,
  invalidOption,
  parseDuration,
  readTag,
  refuseValue,
} from "../contracts/option.js";
import type { QuerySchema, SchemaHook } from "../dialects/pg/model.js";
import { createClient } from "./client.js";
import { commitAndClear, readUnit } from "./commit-clear.js";
import { forwardDiscard } from "./discard.js";
import { poolConfig } from "./connect-options.js";
import { startupSearchPath } from "./namespace.js";
import { servedBy } from "./served-by.js";
import { refuseSubscriber, subscribedSql } from "./server-check.js";
import type { ConnectOptions, Connected } from "./types.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let scopePoolModule: Promise<typeof import("./tenancy/scope-pool.js")> | undefined;

/** Most statements remembered as refused by a standby. The oldest is dropped first. */
const REFUSED_CAP = 256;

/** How many consecutive probe failures open a replica's circuit. */
const CIRCUIT_AT = 2;

/** A health probe is a read that may be sent again on Bun.sql after a lost connection. */
const PROBE: ExecuteOptions = { replay: true };

/** Longest backoff between probes, in milliseconds. */
const BACKOFF_CAP_MS = 30_000;

/** Default `routing.probe`, one second. */
const DEFAULT_PROBE_MS = 1_000;

const CAPABILITY_SQL =
  "select case when to_regprocedure('pg_last_wal_replay_lsn()') is null then false when to_regprocedure('pg_current_wal_insert_lsn()') is null then false else has_function_privilege(to_regprocedure('pg_last_wal_replay_lsn()'), 'execute') and has_function_privilege(to_regprocedure('pg_current_wal_insert_lsn()'), 'execute') end";

/** Replay position and whether the server is still a standby. One statement, one round trip. */
const HEALTH_SQL = "select 1, pg_last_wal_replay_lsn()::text, pg_is_in_recovery()";

/** The same, plus the replay timestamp. Used only when `maxLag` is a duration. */
const HEALTH_TIME_SQL =
  "select 1, pg_last_wal_replay_lsn()::text, pg_is_in_recovery(), pg_last_xact_replay_timestamp()::text";

/** Which cluster a server belongs to. A standby has its primary's value. */
const IDENTITY_SQL = "select system_identifier::text from pg_control_system()";

const INSERT_LSN_SQL = "select pg_current_wal_insert_lsn()::text";

/** `wal_block_size` and `wal_segment_size` in bytes. Read once per client. */
const WAL_PAGES_SQL =
  "select current_setting('wal_block_size'), pg_size_bytes(current_setting('wal_segment_size'))";

/** Bytes of a WAL page header, and of the longer header on the first page of a segment. */
const SHORT_PAGE_HEADER = 24n;
const LONG_PAGE_HEADER = 40n;

const PING_SQL = "select 1";

/** Built-in `routing.select` names, in the order the OKM1120 message lists them. */
const SELECT_NAMES = ["weighted", "roundRobin", "leastConnections", "latencyAware"] as const;

/**
 * How `routing.select` chooses among eligible replicas.
 *
 * A function is the other accepted value.
 */
export const Select = Object.freeze({
  /** Pick a replica in proportion to its weight. The default. */
  weighted: Object.freeze({ "~select": "weighted" as const }),
  /** Walk the eligible replicas in order. */
  roundRobin: Object.freeze({ "~select": "roundRobin" as const }),
  /** Prefer the replica with the fewest checked-out connections. */
  leastConnections: Object.freeze({ "~select": "leastConnections" as const }),
  /** Prefer the replica whose last probe was fastest. */
  latencyAware: Object.freeze({ "~select": "latencyAware" as const }),
});

/** One member of {@link Select}. */
export type SelectMode = (typeof Select)[keyof typeof Select];

/** Whether a session keeps reading where it wrote. */
export const Consistency = Object.freeze({
  /** Keep a session on the endpoint it wrote. The default. */
  session: Object.freeze({ "~consistency": "session" as const }),
  /** A read may use any eligible replica. */
  eventual: Object.freeze({ "~consistency": "eventual" as const }),
});

/** One member of {@link Consistency}. */
export type ConsistencyMode = (typeof Consistency)[keyof typeof Consistency];

/** Where an automatic read goes when no replica is eligible. */
export const Fallback = Object.freeze({
  /** Read the primary. The default. */
  primary: Object.freeze({ "~fallback": "primary" as const }),
  /** Fail the read. */
  error: Object.freeze({ "~fallback": "error" as const }),
});

/** One member of {@link Fallback}. */
export type FallbackMode = (typeof Fallback)[keyof typeof Fallback];

/**
 * EWMA weight for `latencyAware` (D203).
 *
 * The first sample is stored as itself. Later samples use this alpha.
 */
const LATENCY_ALPHA = 0.2;

/** Keys `routing` accepts. */
const ROUTING_KEYS = ["probe", "select", "fallback", "consistency", "maxLag"];

/** `"primary"` or `"replica"`. `route()` and `find({ route })` accept only these. */
export type RouteName = "primary" | "replica";

/**
 * One routing choice.
 *
 * `onRoute` receives this. `inspect()` on a topology client shows the same reason.
 */
export type RouteEvent = {
  /** What the statement was classified as. */
  readonly op: "read" | "write" | "tx" | "lock";
  /** Endpoint name. The primary is `"primary"`. */
  readonly endpoint: string;
  /**
   * `primary-required`, `constraint:primary`, `constraint:replica`,
   * `auto:<name>`, or
   * `fallback:<no-replicas | unhealthy | position-unknown | saturated | behind | unlogged | recovery-conflict | replica-refused>`.
   */
  readonly reason: string;
};

/**
 * One replica passed to a custom `routing.select`.
 *
 * `lag` is the replica's byte lag, or `null` when the primary insert position
 * or the replica replay position has not been seen. `latencyMs` stays `null`
 * until a probe or a successful read has been timed.
 */
export type ReplicaCandidate = {
  /** Endpoint name. */
  readonly name: string;
  /** Configured weight. Zero and below are OKM1120 at connect. */
  readonly weight: number;
  /** In-flight statements this router is running on the replica. */
  readonly inflight: number;
  /** EWMA of observed round-trip time, in milliseconds, or `null`. */
  readonly latencyMs: number | null;
  /** Byte lag behind the primary, or `null` when either position is unknown. */
  readonly lag: number | null;
};

/** What a custom `routing.select` is choosing for. */
type ReplicaSelectContext = {
  /** Automatic reads are the only calls that invoke a custom select. */
  readonly op: "read";
};

/** A built-in strategy name. */
type SelectName = (typeof SELECT_NAMES)[number];

/** `routing.select`. A function runs only for an automatic read with two or more candidates. */
type SelectChoice =
  | SelectName
  | ((
      candidates: readonly ReplicaCandidate[],
      ctx: ReplicaSelectContext,
    ) => ReplicaCandidate | string);

/**
 * A topology client.
 *
 * `route` returns a client that forces one route. That client has no `close`
 * and no `route`. Only the root closes the pools.
 */
export type RoutedClient<S extends QuerySchema, C = undefined> = Connected<S, C> & {
  /**
   * Forces later operations onto the primary or a replica.
   *
   * @param name - `"primary"` or `"replica"`
   * @returns A client with no `close` and no `route`
   */
  route(name: RouteName): Omit<Connected<S, C>, "close">;
};

/**
 * Replay position for one replica.
 *
 * Tests supply this over independent databases. The probe still runs `SELECT 1`
 * on the replica's pool. The position does not come from a mocked driver.
 *
 * @internal
 */
export type ReplicaState = {
  /**
   * @param endpoint - The replica being probed
   * @returns The replay LSN, or `null` when the replica has not replayed
   */
  replayLsn(endpoint: { readonly name: string }): string | null | Promise<string | null>;
  /**
   * Replay timestamp for a time `maxLag`.
   *
   * Omitted, and with no seam, the probe reads `pg_last_xact_replay_timestamp()`
   * only when `maxLag` is a duration.
   *
   * @param endpoint - The replica being probed
   * @returns A timestamp, or `null` when the replica has not replayed a transaction
   */
  replayTime?(endpoint: {
    readonly name: string;
  }): Date | string | null | Promise<Date | string | null>;
};

/** One replica in `{ primary, replicas }`. A string is a URL with weight 1. */
export type ReplicaInput = {
  readonly url: string;
  readonly weight?: number;
  readonly name?: string;
  readonly pool?: { readonly max?: number };
  /** TLS for this replica. It wins over `connect({ ssl })` and over the URL. */
  readonly ssl?: import("./connect-options.js").SslOption;
};

/** The primary and the replicas `topology()` takes. */
export type TopologyInput = {
  readonly primary: string;
  readonly replicas?: readonly (string | ReplicaInput)[];
};

/**
 * How reads are routed: `probe`, `select`, `consistency`, `fallback`, and `maxLag`.
 *
 * `probe` is the background probe interval, `"1s"` when omitted. `select` chooses among eligible replicas. The default is {@link Select.weighted}.
 * `consistency` is {@link Consistency.session} (the default) or {@link Consistency.eventual}. `maxLag` is a
 * duration (`"5s"`, `"500ms"`, `"2m"`) or a size (`"16MB"`, `"512KB"`,
 * `"1GB"`, `"4096B"`). `fallback` is {@link Fallback.primary} (the default) or {@link Fallback.error}.
 */
export type TopologyRouting = {
  readonly probe?: string | number;
  readonly select?:
    | SelectMode
    | ((
        candidates: readonly ReplicaCandidate[],
        ctx: { readonly op: "read" },
      ) => ReplicaCandidate | string);
  readonly consistency?: ConsistencyMode;
  readonly fallback?: FallbackMode;
  readonly maxLag?: string;
};

/** What `topology()` takes: the endpoints and how reads are routed. */
export type TopologySetup = TopologyInput & {
  readonly routing?: TopologyRouting;
};

/** Connect options a client has only when it is connected through `topology()`. */
export type TopologyOptions = {
  /**
   * Called after an endpoint is chosen.
   *
   * A throw is swallowed. The operation still runs.
   */
  readonly onRoute?: (event: RouteEvent) => void;
};

/**
 * The replay seam tests pass to `connectTopology`.
 *
 * It is not part of {@link TopologyOptions}. The published connect options omit it.
 *
 * @internal
 */
export type TopologySeam = {
  /** Test seam for replay positions. Omitted, the probe reads `pg_last_wal_replay_lsn()`. */
  readonly replicaState?: ReplicaState;
};

/** One endpoint after connect. Tests read this. It is not the query path. */
export type EndpointView = {
  readonly name: string;
  readonly role: "primary" | "replica";
  readonly weight: number;
  /** `max` passed to the driver. Absent when connect did not set one. */
  readonly max: number | undefined;
  /** Whether `replication.position` was detected on this endpoint. */
  readonly position: boolean;
  readonly circuit: "closed" | "open";
  readonly failures: number;
  readonly replayLsn: string | null;
  /** Delay until the next probe. The primary is 0. */
  readonly nextDelayMs: number;
};

/** The topology a client was built with. */
export type TopologyView = {
  readonly endpoints: readonly EndpointView[];
};

/** Fields each driver's `open` may read. Extra keys are ignored by that driver. */
type EndpointConfig = {
  readonly url: string;
  readonly dataDir: string;
  readonly max?: number;
  readonly timeouts?: DriverTimeouts;
  readonly prepared?: NamedFeature;
  readonly searchPath?: string;
  readonly ssl?: unknown;
  /** Library options from `connect({ driver })`, passed through to `open`. */
  readonly driver?: Readonly<Record<string, unknown>>;
  /** Which endpoint this pool serves. A replica may skip a connect-time warm-up. */
  readonly role: "primary" | "replica";
};

/** Opens one endpoint. postgres.js reads `url`. PGlite reads `dataDir`. */
export type EndpointOpen = (config: EndpointConfig) => DriverPool | Promise<DriverPool>;

type Endpoint = {
  name: string;
  role: "primary" | "replica";
  weight: number;
  max: number | undefined;
  pool: DriverPool;
  position: boolean;
  circuit: "closed" | "open";
  failures: number;
  replayLsn: string | null;
  /** Parsed replay LSN. Absent until a probe or an on-demand check returns one. */
  replayPos: bigint | undefined;
  /** Replay timestamp, in epoch milliseconds. `null` until a time probe sees one. */
  replayAt: number | null;
  nextDelayMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Smooth weighted round-robin current weight. */
  current: number;
  /** Statements this router has started on the endpoint and not finished. */
  inflight: number;
  /** EWMA of round-trip time. `null` until the first probe or successful read. */
  latencyMs: number | null;
  /** The last probe said `pg_is_in_recovery()`. A promoted server reads `false` until it says `true` again. */
  standby: boolean;
  /** Its `system_identifier` differs from the primary's. It gets no reads. */
  foreign: boolean;
  /** It is another cluster with a logical subscription. `route: "replica"` says so (OKM1957). */
  subscriber: boolean;
  /** The identity check ran since this endpoint's circuit last closed. */
  checked: boolean;
  /** Warnings already printed for this endpoint. Each prints once. */
  warned: { foreign: boolean; grant: boolean };
  /** Sequence number of the latest recovery read started on this endpoint. */
  sampleSeq: number;
  /** Sequence number of the recovery read whose answer `standby` holds. */
  standbySeq: number;
  /**
   * Bumps when this endpoint fails over or its circuit closes again.
   *
   * The row-level security guard caches by this value, so the next use checks
   * the role and the policies again.
   */
  generation: number;
};

/** `"session"` tracks a watermark. `"eventual"` does not. */
type Consistency = "session" | "eventual";

/** A parsed `routing.maxLag`. */
type MaxLag =
  | { readonly kind: "time"; readonly ms: number }
  | { readonly kind: "bytes"; readonly bytes: bigint };

type Handle = {
  closed: boolean;
  probeMs: number;
  consistency: Consistency;
  maxLag: MaxLag | undefined;
  /** At least one replica was configured. */
  hasReplicas: boolean;
  /**
   * Client-wide commit watermark.
   *
   * Absent until a committed write's position read succeeds. Never moves backwards.
   */
  watermark: bigint | undefined;
  /** A committed write's position could not be read. Automatic reads use the primary. */
  positionUnknown: boolean;
  /**
   * Generation of {@link Handle.positionUnknown}.
   *
   * Increments every time the flag is set. A primary probe may clear the flag
   * only when it started in the generation that is still current.
   */
  unknownEpoch: number;
  /** Latest primary insert LSN from a probe or a write. Never moves backwards. */
  primaryLsn: bigint | undefined;
  /**
   * WAL page and segment size of the primary.
   *
   * `undefined` until the first insert position is read. `null` when the server
   * did not report usable sizes, which leaves positions as read.
   */
  walPages: WalPages | null | undefined;
  fallback: "primary" | "error";
  select: SelectChoice;
  /** Last replica `roundRobin` chose. Absent until the first pick. */
  rrLast: Endpoint | undefined;
  /** Reused candidate list. Not held across an await. */
  scratch: Endpoint[];
  onRoute: ((event: RouteEvent) => void) | undefined;
  replicaState: ReplicaState | undefined;
  /** Quoted SQL names of the schema's unlogged tables. A standby cannot read them. */
  unlogged: readonly string[];
  /** Statements a standby refused with 0A000, such as a hand-made view over an unlogged table. Capped at {@link REFUSED_CAP}. */
  refused: Set<string>;
  endpoints: Endpoint[];
  closing: Promise<void> | undefined;
};

const handles = new WeakMap<object, Handle>();

/**
 * Opens one pool per endpoint, detects `replication.position`, and starts replica probes.
 *
 * An automatic read runs the selection pipeline and `routing.select`.
 * `close()` stops the probes and closes every pool this call opened,
 * including clients from `route`.
 *
 * @param target - `{ primary, replicas }` as `topology()` was given it
 * @param options - Schema, pool default, probe interval, and the optional seam
 * @param open - The driver's `open`
 * @returns The client
 */
export async function connectTopology<
  S extends QuerySchema,
  C extends { readonly hook: SchemaHook } | undefined = undefined,
>(
  target: object,
  options: ConnectOptions<S, C> &
    TopologyOptions &
    TopologySeam & {
      readonly routing?: TopologyRouting;
      readonly max?: number;
      readonly prepared?: NamedFeature;
      readonly searchPath?: string;
      readonly ssl?: unknown;
      /** Resolved listen URL. The public option is `listen`. */
      readonly listenUrl?: string;
      readonly listenTls?: {
        readonly url: string;
        readonly ssl?: unknown;
        readonly channelBinding?: "disable" | "prefer" | "require";
      };
    },
  open: EndpointOpen,
): Promise<RoutedClient<S, C>> {
  if (Object.prototype.hasOwnProperty.call(options.schema.model, "route")) {
    invalidOption('Table "route" collides with client.route().', "Rename the table.");
  }
  refuseRouting(options.routing);
  if ((options as { readonly readOnly?: unknown }).readOnly !== undefined) {
    invalidOption("readOnly does not take a topology.", "Connect the read-only client to one URL.");
  }
  const consistency = readConsistency(options.routing?.consistency);
  const maxLag = readMaxLag(options.routing?.maxLag);
  const select = readSelect(options.routing?.select);
  const primaryUrl = readPrimary(target);
  const replicas = readReplicas(target);
  const probeMs = readProbe(options.routing?.probe);
  const defaults = driverFields(options);
  const opened: Endpoint[] = [];
  try {
    opened.push(
      await openEndpoint(
        open,
        primaryUrl,
        defaults.max,
        defaults,
        "primary",
        "primary",
        1,
        probeMs,
      ),
    );
    for (let index = 0; index < replicas.length; index += 1) {
      const replica = replicas[index];
      if (replica === undefined) continue;
      const name = replica.name ?? `replica-${String(index + 1)}`;
      opened.push(
        await openEndpoint(
          open,
          replica.url,
          replica.max ?? defaults.max,
          defaults,
          name,
          "replica",
          replica.weight,
          probeMs,
          replica.ssl,
        ),
      );
    }
    assertNames(opened);
    await Promise.all(opened.map((endpoint) => detectPosition(endpoint)));
    const replicaEndpoints = opened.filter((endpoint) => endpoint.role === "replica");
    const handle: Handle = {
      closed: false,
      probeMs,
      consistency,
      maxLag,
      hasReplicas: replicaEndpoints.length > 0,
      watermark: undefined,
      positionUnknown: false,
      unknownEpoch: 0,
      primaryLsn: undefined,
      walPages: undefined,
      fallback: readFallback(options.routing?.fallback),
      select,
      rrLast: undefined,
      scratch: [],
      onRoute: options.onRoute,
      replicaState: options.replicaState,
      unlogged: unloggedNames(options.schema),
      refused: new Set(),
      endpoints: opened,
      closing: undefined,
    };
    await Promise.all([
      ...replicaEndpoints.map((endpoint) => sample(handle, endpoint)),
      samplePrimary(handle),
    ]);
    for (const endpoint of replicaEndpoints) {
      // One miss at connect leaves the replica out. Later probes still use
      // two failures to open a circuit that has closed again.
      if (endpoint.failures > 0) {
        if (endpoint.failures < CIRCUIT_AT) endpoint.failures = CIRCUIT_AT;
        endpoint.circuit = "open";
      }
      endpoint.nextDelayMs = delayFor(probeMs, endpoint);
      schedule(handle, endpoint);
    }
    schedulePrimary(handle);
    const primary = opened[0];
    if (primary === undefined) {
      invalidOption("A topology needs one primary URL.", PRIMARY_FIX);
    }
    const shared = {
      http: options.errors?.http,
      includeValues: options.errors?.includeValues,
      logger: options.logger,
      signal: options.signal,
      timeout: options.timeout,
      timeouts: options.timeouts,
      tx: options.tx,
      observe: options.observe,
      onWrite: options.onWrite,
      warnings: options.warnings,
      onQuery: options.onQuery,
      limits: options.limits,
      catalog: options.catalog,
      catalogDir: options.catalogDir,
      requireMeta: options.requireMeta,
      generators: options.generators,
      session: options.session,
      writeSql: options.writeSql,
      listenUrl: options.listenUrl ?? primaryUrl,
      // `createClient` reads whether the caller named it.
      ...((options as { listen?: unknown }).listen !== undefined
        ? { listen: (options as { listen?: unknown }).listen }
        : {}),
      ...(options.listenTls !== undefined ? { listenTls: options.listenTls } : {}),
      targetUrl: primaryUrl,
      ...(defaults.searchPath !== undefined ? { searchPath: defaults.searchPath } : {}),
    };
    const router = routePool(handle);
    const client = createClient(options.schema, router, {
      ownsPool: true,
      ...shared,
    });
    const routed = client as RoutedClient<S, C>;
    routed.route = (name) => derive(options.schema, handle, router, shared, name);
    Object.defineProperty(routed, "using", {
      configurable: true,
      enumerable: false,
      value() {
        invalidOption("using() was removed.", 'Call route("primary") or route("replica").');
      },
    });
    return instrument(routed, handle);
  } catch (error) {
    for (const endpoint of opened) {
      if (endpoint.timer !== undefined) clearTimeout(endpoint.timer);
      endpoint.timer = undefined;
    }
    await Promise.all(opened.map((endpoint) => endpoint.pool.close()));
    throw error;
  }
}

/**
 * Reads the endpoints recorded for a client this module built.
 *
 * A string `connect` has no record. Routing does not call this.
 *
 * @param client - The value `connect` returned
 * @returns The endpoints, or `undefined` when `client` is not a topology client
 */
export function readTopology(client: object): TopologyView | undefined {
  const handle = handles.get(client);
  if (handle === undefined) return undefined;
  return {
    endpoints: handle.endpoints.map((endpoint) => ({
      name: endpoint.name,
      role: endpoint.role,
      weight: endpoint.weight,
      max: endpoint.max,
      position: endpoint.position,
      circuit: endpoint.circuit,
      failures: endpoint.failures,
      replayLsn: endpoint.replayLsn,
      nextDelayMs: endpoint.nextDelayMs,
    })),
  };
}

/**
 * Shows routing reasons from `inspect()` on this client.
 *
 * The body stays in this module. The stubbed startup graph replaces the
 * module with an empty file, so the reasons cost nothing there. A preview
 * restores the selector weights so `inspect` does not change the next pick.
 * `onRoute` is not called.
 *
 * @param client - Client `connect` or `route` returned
 * @param handle - Pools and the watermark
 * @param forced - Route `route()` injected. A call's `route` wins when this is absent
 * @returns The same client, with reads reporting the reason
 */
function instrument<T extends object>(client: T, handle: Handle, forced?: RouteName): T {
  // A Proxy is the client the caller holds. The cast keeps `route` and the tables.
  const proxy = new Proxy(client, {
    get(target, key, receiver) {
      if (key === "route" || key === "using") return Reflect.get(target, key, receiver);
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return retarget(value, handle, forced);
      if (key === "tx") {
        return (...args: unknown[]) => {
          const index = typeof args[0] === "function" ? 0 : 1;
          const fn = args[index];
          if (typeof fn === "function") {
            args[index] = (inner: unknown, ...rest: unknown[]) =>
              (fn as (client: unknown, ...more: unknown[]) => unknown)(
                typeof inner === "object" && inner !== null
                  ? instrument(inner, handle, "primary")
                  : inner,
                ...rest,
              );
          }
          return (value as (...inner: unknown[]) => unknown).apply(target, args);
        };
      }
      return (...args: unknown[]) =>
        retarget((value as (...inner: unknown[]) => unknown).apply(target, args), handle, forced);
    },
  }) as T;
  handles.set(proxy, handle);
  return proxy;
}

function wrapTable(table: object, handle: Handle, forced: RouteName | undefined): object {
  return new Proxy(table, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const route = forced ?? readCallRoute(args[0]);
        return retarget(
          (value as (...inner: unknown[]) => unknown).apply(target, args),
          handle,
          route,
        );
      };
    },
  });
}

function retarget(value: unknown, handle: Handle, route: RouteName | undefined): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (
    typeof Reflect.get(value, "inspect") === "function" &&
    typeof Reflect.get(value, "then") === "function"
  ) {
    return showReason(value, handle, route);
  }
  if (typeof Reflect.get(value, "find") === "function") return wrapTable(value, handle, route);
  if (typeof Reflect.get(value, "table") === "function") return instrument(value, handle, route);
  return value;
}

function showReason(query: object, handle: Handle, route: RouteName | undefined): object {
  return new Proxy(query, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (key === "inspect" && typeof value === "function") {
        const inspect = value as (this: object) => unknown;
        return () =>
          Promise.resolve(inspect.call(target)).then(async (view) => {
            if (typeof view !== "object" || view === null) return view;
            const sql = Reflect.get(view, "sql");
            const text =
              typeof sql === "object" &&
              sql !== null &&
              typeof Reflect.get(sql, "text") === "string"
                ? (Reflect.get(sql, "text") as string)
                : "";
            const choice = await preview(handle, text, route);
            return {
              ...view,
              routing: {
                endpoint: choice.endpoint.name,
                role: choice.endpoint.role,
                reason: choice.reason,
              },
            };
          });
      }
      if ((key === "all" || key === "required") && typeof value === "function") {
        const method = value as (this: object, ...args: unknown[]) => unknown;
        return (...args: unknown[]) => retarget(method.apply(target, args), handle, route);
      }
      return typeof value === "function"
        ? (value as (this: object) => unknown).bind(target)
        : value;
    },
  });
}

function readCallRoute(value: unknown): RouteName | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const route = Reflect.get(value, "route");
  return route === "primary" || route === "replica" ? route : undefined;
}

/**
 * The endpoint `choose` would pick, without moving the selector.
 *
 * @param handle - Weights and the round-robin cursor
 * @param text - Statement text
 * @param route - Forced route, or absent
 * @returns The choice `inspect` reports
 */
async function preview(handle: Handle, text: string, route: string | undefined): Promise<Choice> {
  const currents = handle.endpoints.map((endpoint) => endpoint.current);
  const rrLast = handle.rrLast;
  try {
    return await choose(handle, text, route);
  } finally {
    for (let index = 0; index < handle.endpoints.length; index += 1) {
      const endpoint = handle.endpoints[index];
      if (endpoint !== undefined) endpoint.current = currents[index] ?? 0;
    }
    handle.rrLast = rrLast;
  }
}

function refuseRouting(routing: TopologyRouting | undefined): void {
  if (routing === undefined) return;
  if (typeof routing !== "object" || routing === null || Array.isArray(routing)) {
    refuseValue("topology()", "the option `routing`", routing, "Pass routing as an object.");
  }
  closedKeys("topology({ routing })", routing, ROUTING_KEYS);
}

/**
 * `routing.select`. Omitted means smooth weighted round-robin.
 *
 * @param value - The option the caller passed
 * @returns The strategy
 */
function readSelect(value: unknown): SelectChoice {
  if (value === undefined) return "weighted";
  if (typeof value === "function") return value as SelectChoice;
  const found = readTag(value, "~select", SELECT_NAMES);
  if (found !== undefined) return found;
  throw new OkmError(
    "OKM1120",
    `routing.select must be a Select member from "okmodel/pg/topology", or a function.`,
    {
      fix: {
        summary:
          "Pass Select.weighted, Select.roundRobin, Select.leastConnections, or Select.latencyAware, or a function.",
      },
    },
  );
}

/**
 * `routing.consistency`. Omitted means `"session"`.
 *
 * @param value - The option the caller passed
 * @returns The mode
 */
function readConsistency(value: unknown): Consistency {
  if (value === undefined) return "session";
  const found = readTag(value, "~consistency", ["session", "eventual"] as const);
  if (found !== undefined) return found;
  invalidOption(
    `routing.consistency must be Consistency.session or Consistency.eventual. ${shown(value)} is not one of those.`,
    'Pass Consistency.session or Consistency.eventual from "okmodel/pg/topology".',
  );
}

/**
 * `routing.maxLag`. Omitted means no lag filter.
 *
 * A bare number is rejected: the unit would be ambiguous.
 *
 * @param value - The option the caller passed
 * @returns The filter, or `undefined` when omitted
 */
function readMaxLag(value: unknown): MaxLag | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    invalidOption(maxLagMessage(shown(value)), MAX_LAG_FIX);
  }
  const time = parseDuration(value);
  if (time !== undefined) return { kind: "time", ms: time };
  const text = value.trim();
  const size = /^(\d+(?:\.\d+)?)(B|KB|MB|GB)$/.exec(text);
  if (size !== null) {
    const amount = Number(size[1]);
    const unit = size[2];
    if (!Number.isFinite(amount) || amount < 0 || unit === undefined) {
      invalidOption(maxLagMessage(value), MAX_LAG_FIX);
    }
    return { kind: "bytes", bytes: scaleBytes(amount, unit) };
  }
  invalidOption(maxLagMessage(value), MAX_LAG_FIX);
}

const PRIMARY_FIX = 'Pass the primary URL: topology({ primary: "postgres://host/db" }).';
const MAX_LAG_FIX = 'Pass a duration such as "5s" or a size such as "16MB".';

/** The OKM1120 text for a `maxLag` value. */
function maxLagMessage(value: string): string {
  return `routing.maxLag must be a duration ("5s", "500ms", "2m", "1h", "1d") or a size ("16MB", "512KB", "1GB", "4096B"). A bare number is not a duration here. ${value} is not one of those forms.`;
}

/** `amount` in `unit`, as bytes. `KB` is 1024. */
function scaleBytes(amount: number, unit: string): bigint {
  const scale =
    unit === "B" ? 1n : unit === "KB" ? 1024n : unit === "MB" ? 1_048_576n : 1_073_741_824n;
  if (Number.isInteger(amount)) return BigInt(amount) * scale;
  return BigInt(Math.trunc(amount * Number(scale)));
}

function readPrimary(target: object): string {
  const value = fields(target);
  closedKeys("topology()", value, ["primary", "replicas"]);
  const primary = value.primary;
  if (typeof primary !== "string" || primary.length === 0) {
    invalidOption(
      "A topology needs one primary URL. Accepted shape: { primary, replicas }.",
      "Pass the primary URL as a string.",
    );
  }
  return primary;
}

type ParsedReplica = {
  readonly url: string;
  readonly weight: number;
  readonly name: string | undefined;
  readonly max: number | undefined;
  readonly ssl: unknown;
};

function readReplicas(target: object): readonly ParsedReplica[] {
  const value = fields(target).replicas;
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    refuseValue(
      "topology()",
      "the option `replicas`",
      value,
      'Pass a list of URLs or { url, weight, name, pool, ssl }: replicas: ["postgres://host/db"].',
    );
  }
  return value.map((entry, index) => readReplica(entry, index));
}

function readReplica(entry: unknown, index: number): ParsedReplica {
  if (typeof entry === "string") {
    if (entry.length === 0) {
      invalidOption(
        `replicas[${String(index)}] is an empty URL.`,
        'Write the replica URL, such as "postgres://host/db".',
      );
    }
    return { url: entry, weight: 1, name: undefined, max: undefined, ssl: undefined };
  }
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    refuseValue(
      "topology()",
      `replicas[${String(index)}]`,
      entry,
      'Pass a URL or { url, weight, name, pool, ssl }, such as "postgres://host/db".',
    );
  }
  const value = fields(entry);
  closedKeys(`replicas[${String(index)}]`, value, ["url", "weight", "name", "pool", "ssl"]);
  const url = value.url;
  if (typeof url !== "string" || url.length === 0) {
    invalidOption(
      `replicas[${String(index)}] needs a url.`,
      'Pass url: "postgres://host/db" for this replica.',
    );
  }
  return {
    url,
    weight: readWeight(value.weight, index),
    name: readName(value.name, index),
    max: readPoolMax(value.pool, index),
    ssl: value.ssl,
  };
}

function readWeight(value: unknown, index: number): number {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    invalidOption(
      `replicas[${String(index)}].weight must be a positive number.`,
      "Pass weight: 2, a number above 0. A replica with weight 2 gets twice the reads of weight 1.",
    );
  }
  return value;
}

function readName(value: unknown, index: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    invalidOption(
      `replicas[${String(index)}].name must be a non-empty string.`,
      'Pass name: "replica-a", or leave name out.',
    );
  }
  return value;
}

function readPoolMax(value: unknown, index: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalidOption(
      `replicas[${String(index)}].pool must be { max }.`,
      "Pass pool: { max: 4 }, or leave pool out.",
    );
  }
  const pool = fields(value);
  closedKeys(`replicas[${String(index)}].pool`, pool, ["max"]);
  const max = pool.max;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
    invalidOption(
      `replicas[${String(index)}].pool.max must be a positive integer.`,
      "Pass pool: { max: 4 }, a whole number from 1 up.",
    );
  }
  return max;
}

function readProbe(value: string | number | undefined): number {
  if (value === undefined) return DEFAULT_PROBE_MS;
  const parsed = parseDuration(value);
  if (parsed === undefined || !(parsed > 0)) {
    invalidOption(
      "routing.probe must be a duration above 0: a number of milliseconds, or digits and ms, s, m, h, or d.",
      'Pass probe: "1s" or a number of milliseconds above 0.',
    );
  }
  return parsed;
}

function assertNames(endpoints: readonly Endpoint[]): void {
  const seen = new Set<string>();
  for (const endpoint of endpoints) {
    if (seen.has(endpoint.name)) {
      invalidOption(
        `Endpoint name ${endpoint.name} is used twice.`,
        "Give each endpoint its own name.",
      );
    }
    seen.add(endpoint.name);
  }
}

type DriverFields = {
  readonly max: number | undefined;
  readonly idleTimeoutMs: number | undefined;
  readonly timeouts: DriverTimeouts | undefined;
  readonly prepared: NamedFeature | undefined;
  readonly searchPath: string | undefined;
  readonly ssl: unknown;
  readonly driver: Readonly<Record<string, unknown>> | undefined;
};

function driverFields(options: object): DriverFields {
  const value = fields(options);
  const prepared = value.prepared;
  const bounds = poolConfig(options);
  return {
    max: typeof value.max === "number" ? value.max : undefined,
    idleTimeoutMs: bounds.idleTimeoutMs,
    timeouts: bounds.timeouts,
    prepared:
      typeof prepared === "object" &&
      prepared !== null &&
      (prepared as { readonly "~feature"?: unknown })["~feature"] === "named"
        ? (prepared as NamedFeature)
        : undefined,
    searchPath: startupSearchPath({
      searchPath: typeof value.searchPath === "string" ? value.searchPath : undefined,
      catalogDir: typeof value.catalogDir === "string" ? value.catalogDir : undefined,
    }),
    ssl: value.ssl,
    driver:
      typeof value.driver === "object" && value.driver !== null && !Array.isArray(value.driver)
        ? (value.driver as Readonly<Record<string, unknown>>)
        : undefined,
  };
}

async function openEndpoint(
  open: EndpointOpen,
  url: string,
  max: number | undefined,
  defaults: DriverFields,
  name: string,
  role: "primary" | "replica",
  weight: number,
  probeMs: number,
  ownSsl?: unknown,
): Promise<Endpoint> {
  const ssl = ownSsl !== undefined ? ownSsl : defaults.ssl;
  const pool = await open({
    url,
    dataDir: url,
    role,
    ...(max !== undefined ? { max } : {}),
    ...(defaults.idleTimeoutMs !== undefined ? { idleTimeout: defaults.idleTimeoutMs } : {}),
    ...(defaults.timeouts !== undefined ? { timeouts: defaults.timeouts } : {}),
    ...(defaults.prepared !== undefined ? { prepared: defaults.prepared } : {}),
    ...(defaults.searchPath !== undefined ? { searchPath: defaults.searchPath } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
    ...(defaults.driver !== undefined ? { driver: defaults.driver } : {}),
  });
  return {
    name,
    role,
    weight,
    max,
    pool,
    position: false,
    circuit: "closed",
    failures: 0,
    replayLsn: null,
    replayPos: undefined,
    replayAt: null,
    nextDelayMs: role === "replica" ? probeMs : 0,
    timer: undefined,
    current: 0,
    inflight: 0,
    latencyMs: null,
    standby: true,
    foreign: false,
    subscriber: false,
    checked: false,
    warned: { foreign: false, grant: false },
    sampleSeq: 0,
    standbySeq: 0,
    generation: 0,
  };
}

async function detectPosition(endpoint: Endpoint): Promise<void> {
  try {
    const result = await endpoint.pool.execute(CAPABILITY_SQL, undefined, PROBE);
    endpoint.position = truth(result.rows[0]?.[0]);
  } catch {
    endpoint.position = false;
  }
}

async function sample(handle: Handle, endpoint: Endpoint): Promise<void> {
  try {
    const sampled = await readPosition(handle, endpoint);
    const reopened = endpoint.circuit === "open";
    if (reopened) endpoint.checked = false;
    if (!endpoint.checked && handle.replicaState === undefined) {
      await proveIdentity(handle, endpoint);
    }
    endpoint.failures = 0;
    endpoint.circuit = "closed";
    if (reopened) endpoint.generation += 1;
    applySample(endpoint, sampled);
    // A replica that was down at connect never learned this. The next probe
    // that answers reads it once, so a session watermark can use it again.
    if (!endpoint.position) await detectPosition(endpoint);
  } catch {
    endpoint.failures += 1;
    if (endpoint.failures >= CIRCUIT_AT) endpoint.circuit = "open";
  }
}

/** One probe or on-demand reading of a replica. */
type Sampled = {
  readonly lsn: string | null;
  readonly time: string | null;
  /** `pg_is_in_recovery()`, or `null` when the read did not say. */
  readonly recovering: boolean | null;
  /** Order in which this endpoint's reads started. */
  readonly seq: number;
};

async function readPosition(handle: Handle, endpoint: Endpoint): Promise<Sampled> {
  const state = handle.replicaState;
  const started = performance.now();
  endpoint.sampleSeq += 1;
  const seq = endpoint.sampleSeq;
  if (state === undefined) {
    const sql = handle.maxLag?.kind === "time" ? HEALTH_TIME_SQL : HEALTH_SQL;
    const result = await endpoint.pool.execute(sql, undefined, PROBE);
    observe(endpoint, performance.now() - started);
    const row = result.rows[0];
    return {
      lsn: row?.[1] ?? null,
      time: row?.[3] ?? null,
      recovering: row === undefined ? null : recoveryOf(row[2]),
      seq,
    };
  }
  await endpoint.pool.execute(PING_SQL, undefined, PROBE);
  observe(endpoint, performance.now() - started);
  const lsn = await state.replayLsn({ name: endpoint.name });
  if (typeof lsn !== "string" && lsn !== null) {
    invalidOption(
      "ReplicaState.replayLsn must return a WAL position or null.",
      'Return the replay position as text, such as "0/16B3748", or null when it is unknown.',
    );
  }
  return { lsn, time: await seamTime(handle, endpoint, state), recovering: null, seq };
}

/** The seam's replay timestamp, when `maxLag` is a duration and the seam provides one. */
async function seamTime(
  handle: Handle,
  endpoint: Endpoint,
  state: ReplicaState,
): Promise<string | null> {
  if (handle.maxLag?.kind !== "time" || state.replayTime === undefined) return null;
  const value = await state.replayTime({ name: endpoint.name });
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || value === null) return value;
  return invalidOption(
    "ReplicaState.replayTime must return a timestamp or null.",
    "Return a Date, an ISO timestamp string, or null when it is unknown.",
  );
}

/** Stores a replay position when it moves forward, and a replay timestamp when present. */
function applySample(endpoint: Endpoint, sampled: Sampled): void {
  if (sampled.lsn !== null) noteReplay(endpoint, sampled.lsn);
  if (sampled.time !== null) noteTime(endpoint, sampled.time);
  // A read that started before the one `standby` already holds is older, even when it answers later.
  if (sampled.recovering !== null && sampled.seq > endpoint.standbySeq) {
    endpoint.standbySeq = sampled.seq;
    endpoint.standby = sampled.recovering;
  }
}

/** `pg_is_in_recovery()` as a boolean. Only an explicit `false` takes a replica out. */
function recoveryOf(value: string | null | undefined): boolean | null {
  if (value === "t" || value === "true" || value === "1") return true;
  if (value === "f" || value === "false" || value === "0") return false;
  return null;
}

/**
 * Compares `system_identifier` on the primary and on a replica, once per circuit.
 *
 * A different one is another cluster: the endpoint gets no reads and one
 * warning. A server that will not say (42501, or no such function) keeps
 * today's behaviour and one warning that names the grant. A lost connection
 * throws, so the probe counts it and the check runs again.
 *
 * @param handle - Primary pool
 * @param endpoint - The replica a probe just reached
 */
async function proveIdentity(handle: Handle, endpoint: Endpoint): Promise<void> {
  const primary = handle.endpoints[0];
  if (primary === undefined) return;
  let own: string | undefined;
  try {
    own = await readIdentity(endpoint);
  } catch (error) {
    if (!unreadable(error)) throw error;
    warnGrant(endpoint);
    endpoint.checked = true;
    return;
  }
  let main: string | undefined;
  try {
    main = await readIdentity(primary);
  } catch (error) {
    // Not proven yet. The next probe asks again. Reads stay as they were.
    if (unreadable(error)) {
      warnGrant(primary);
      endpoint.checked = true;
    }
    return;
  }
  endpoint.checked = true;
  if (own === undefined || main === undefined) return;
  endpoint.foreign = own !== main;
  endpoint.subscriber = endpoint.foreign && (await readSubscribed(endpoint));
  if (endpoint.foreign && !endpoint.warned.foreign) {
    endpoint.warned.foreign = true;
    console.warn(
      endpoint.subscriber
        ? `okmodel: OKM1957: replica "${endpoint.name}" is a logical-replication subscriber, which is not supported. It gets no reads.`
        : `okmodel: replica "${endpoint.name}" is not a standby of the primary (its system_identifier differs). It gets no reads.`,
    );
  }
}

async function readSubscribed(endpoint: Endpoint): Promise<boolean> {
  const result = await endpoint.pool.execute(`select ${subscribedSql}`, undefined, PROBE);
  return result.rows[0]?.[0] === "t";
}

async function readIdentity(endpoint: Endpoint): Promise<string | undefined> {
  const result = await endpoint.pool.execute(IDENTITY_SQL, undefined, PROBE);
  const value = result.rows[0]?.[0];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The server refused the identity read: no EXECUTE (42501) or no such function (42883). */
function unreadable(error: unknown): boolean {
  const codes = errorCodes(error);
  return codes.includes("42501") || codes.includes("42883");
}

function warnGrant(endpoint: Endpoint): void {
  if (endpoint.warned.grant) return;
  endpoint.warned.grant = true;
  console.warn(
    `okmodel: could not check that "${endpoint.name}" is a standby of the primary. Grant EXECUTE on pg_control_system() to the connecting role so a replica of another cluster is refused. Reads still use it.`,
  );
}

/** Keeps the higher replay LSN. A later lower reading is not a safe bound. */
function noteReplay(endpoint: Endpoint, text: string): void {
  const pos = parseLsn(text);
  if (pos === undefined) return;
  if (endpoint.replayPos !== undefined && pos < endpoint.replayPos) return;
  endpoint.replayPos = pos;
  endpoint.replayLsn = text.trim();
}

/** Stores a replay timestamp. */
function noteTime(endpoint: Endpoint, text: string): void {
  const parsed = parseTime(text);
  if (parsed === undefined) return;
  endpoint.replayAt = parsed;
}

/**
 * Records one round trip.
 *
 * The first sample is stored as itself. Later samples use {@link LATENCY_ALPHA}.
 *
 * @param endpoint - The replica that answered
 * @param sampleMs - Elapsed milliseconds
 */
function observe(endpoint: Endpoint, sampleMs: number): void {
  const previous = endpoint.latencyMs;
  endpoint.latencyMs =
    previous === null ? sampleMs : LATENCY_ALPHA * sampleMs + (1 - LATENCY_ALPHA) * previous;
}

function delayFor(probeMs: number, endpoint: Endpoint): number {
  if (endpoint.circuit === "closed") return probeMs;
  const steps = Math.min(Math.max(endpoint.failures - 1, 1), 8);
  const delay = probeMs * 2 ** steps;
  return delay > BACKOFF_CAP_MS ? BACKOFF_CAP_MS : delay;
}

function schedule(handle: Handle, endpoint: Endpoint): void {
  if (handle.closed || endpoint.role !== "replica") return;
  const timer = setTimeout(() => {
    endpoint.timer = undefined;
    void runProbe(handle, endpoint);
  }, endpoint.nextDelayMs);
  timer.unref();
  endpoint.timer = timer;
}

/** Samples the primary insert LSN on the same interval as the replica probes. */
function schedulePrimary(handle: Handle): void {
  const primary = handle.endpoints[0];
  if (handle.closed || primary === undefined || !probesPrimary(handle)) return;
  const timer = setTimeout(() => {
    primary.timer = undefined;
    void runPrimary(handle);
  }, handle.probeMs);
  timer.unref();
  primary.timer = timer;
}

async function runPrimary(handle: Handle): Promise<void> {
  if (handle.closed) return;
  await samplePrimary(handle);
  if (handle.closed) return;
  schedulePrimary(handle);
}

/**
 * Reads `pg_current_wal_insert_lsn()` on the primary.
 *
 * A success refreshes the lag baseline. It may also clear `position unknown`
 * when this probe started while that flag was set and nothing has marked a
 * newer generation since. A query issued earlier can sit below the commit
 * whose position read failed, so that result does not move the watermark.
 *
 * @param handle - Primary pool and watermark
 */
async function samplePrimary(handle: Handle): Promise<void> {
  if (!probesPrimary(handle)) return;
  const primary = handle.endpoints[0];
  if (primary === undefined) return;
  const epoch = handle.unknownEpoch;
  const wasUnknown = handle.positionUnknown;
  try {
    const lsn = await readInsertLsn(handle, primary.pool);
    if (lsn === undefined) return;
    if (wasUnknown && handle.unknownEpoch === epoch && handle.positionUnknown) {
      raiseWatermark(handle, lsn);
      return;
    }
    notePrimary(handle, lsn);
  } catch {
    // The last sample stays. A later probe or write can recover.
  }
}

/** The primary insert LSN is useful for session recovery and for `maxLag`. */
function probesPrimary(handle: Handle): boolean {
  if (!handle.hasReplicas) return false;
  const primary = handle.endpoints[0];
  if (primary === undefined || !primary.position) return false;
  return handle.consistency === "session" || handle.maxLag !== undefined;
}

async function runProbe(handle: Handle, endpoint: Endpoint): Promise<void> {
  if (handle.closed) return;
  await sample(handle, endpoint);
  if (handle.closed) return;
  endpoint.nextDelayMs = delayFor(handle.probeMs, endpoint);
  schedule(handle, endpoint);
}

function closeHandle(handle: Handle, graceMs?: number): Promise<void> {
  handle.closing ??= shutdown(handle, graceMs);
  return handle.closing;
}

async function shutdown(handle: Handle, graceMs: number | undefined): Promise<void> {
  handle.closed = true;
  for (const endpoint of handle.endpoints) {
    if (endpoint.timer !== undefined) clearTimeout(endpoint.timer);
    endpoint.timer = undefined;
  }
  await Promise.all(
    handle.endpoints.map((endpoint) =>
      (endpoint.pool as { close(graceMs?: number): Promise<void> }).close(graceMs),
    ),
  );
}

type Choice = {
  endpoint: Endpoint;
  op: RouteEvent["op"];
  reason: string;
  /** The dialect probe is not a tenant statement. */
  skipGuard?: boolean;
  /** A stream batch. A connection failure does not move to another endpoint. */
  pinned?: boolean;
  /** The statement, on an automatic replica read, so a 0A000 refusal can be remembered. */
  text?: string;
};

type ClientOpts = Parameters<typeof createClient>[2];

/** Marks a pool whose reads may go to different servers: the `watch` WAL gate stays off on it. */
function markRouted(pool: DriverPool): void {
  Object.defineProperty(pool, Symbol.for("okmodel.pool.routed"), { value: true });
}

/**
 * Routes one statement. The session is this handle: one per `connect`, shared
 * by `for()` and by a connection from `reserve()`.
 *
 * @param handle - Pools, the watermark, and `onRoute`
 * @returns The pool `createClient` holds
 */
function routePool(handle: Handle): DriverPool {
  const primary = handle.endpoints[0];
  if (primary === undefined) {
    invalidOption("A topology needs one primary URL.", PRIMARY_FIX);
  }
  const pool: DriverPool = {
    capabilities: primary.pool.capabilities,
    execute: async (text, params, options) => {
      if (handle.closed) closed();
      const choice = await resolve(handle, text, options);
      const result = await attempt(handle, choice, (endpoint) =>
        endpoint.pool.execute(text, params, strip(options)),
      );
      if (choice.op === "write") await noteWrite(handle, primary.pool);
      return result;
    },
    batch: async (statements, options) => {
      if (handle.closed) closed();
      if (options?.route === "replica") replicaRefused();
      const reason = options?.route === "primary" ? "constraint:primary" : "primary-required";
      tell(handle, { op: "write", endpoint: primary.name, reason });
      await callGuard(primary);
      const result = await primary.pool.batch(statements, strip(options));
      await noteWrite(handle, primary.pool);
      return result;
    },
    stats: () => primary.pool.stats(),
    close: (graceMs?: number) => closeHandle(handle, graceMs),
  };
  if (handle.hasReplicas) markRouted(pool);
  if (primary.pool.reserve !== undefined) {
    pool.reserve = async () => {
      if (handle.closed) closed();
      tell(handle, {
        op: "tx",
        endpoint: primary.name,
        reason: "primary-required",
      });
      return wrap(handle, await primary.pool.reserve!());
    };
  }
  if (primary.pool.describe !== undefined) {
    pool.describe = async (text, params) => {
      const choice = await choose(handle, text, undefined);
      tell(handle, {
        op: choice.op,
        endpoint: choice.endpoint.name,
        reason: choice.reason,
      });
      if (choice.endpoint.pool.describe !== undefined) {
        return choice.endpoint.pool.describe(text, params);
      }
      return primary.pool.describe!(text, params);
    };
  }
  if (primary.pool.stream !== undefined) {
    pool.stream = (text, params) => readStream(handle, text, undefined, params, primary.pool);
  }
  if (primary.pool.listen !== undefined) {
    pool.listen = (channel, onNotify) => {
      tell(handle, {
        op: "read",
        endpoint: primary.name,
        reason: "primary-required",
      });
      return primary.pool.listen!(channel, onNotify);
    };
  }
  if (primary.pool.outcome !== undefined) {
    // The question goes to the primary's own endpoint, never to a replica.
    pool.outcome = (id, timeout) => primary.pool.outcome!(id, timeout);
  }
  if (primary.pool.cancel !== undefined) {
    pool.cancel = () => {
      for (const endpoint of handle.endpoints) endpoint.pool.cancel?.();
    };
  }
  const routed = pool as RlsRouted;
  routed.okmReadOnlyUnit = (text, params, prelude, options) =>
    readOnlyUnit(handle, text, params, prelude, options);
  routed.okmReadOnlyStream = (text, params, prelude, options) =>
    readOnlyStream(handle, text, params, prelude, options);
  routed.okmEndpoints = () =>
    handle.endpoints.map((endpoint) => ({
      name: endpoint.name,
      generation: endpoint.generation,
      pool: endpoint.pool,
    }));
  reportStatements(pool, handle);
  const watchKind = (primary.pool as unknown as Record<symbol, unknown>)[Symbol.for("okm.w")];
  if (typeof watchKind === "number") {
    Object.defineProperty(pool, Symbol.for("okm.w"), { value: watchKind });
  }
  return pool;
}

type NamedReport = {
  readonly mode: "named" | "unnamed";
  readonly breaker: "closed" | "open" | "latched";
  readonly routed: { readonly named: number; readonly unnamed: number; readonly fallback: number };
  readonly unnamedBecause: Readonly<Record<string, number>>;
};

const BREAKER_RANK = { closed: 0, open: 1, latched: 2 } as const;

/**
 * Lets `db.statements()` sum the named-statement counters of every endpoint. The value carries
 * `report` only: `feature` stays off, so Bun.sql with a topology and `named()` is still refused.
 * Nothing runs on the hot path.
 *
 * @param pool - The routed pool
 * @param handle - Pools of every endpoint
 */
function reportStatements(pool: DriverPool, handle: Handle): void {
  Object.defineProperty(pool, Symbol.for("okm.statements"), {
    enumerable: true,
    value: {
      report: async (): Promise<NamedReport> => {
        const sum = {
          mode: "unnamed" as NamedReport["mode"],
          breaker: "closed" as NamedReport["breaker"],
          routed: { named: 0, unnamed: 0, fallback: 0 },
        };
        const because: Record<string, number> = {};
        for (const endpoint of handle.endpoints) {
          const found = (
            endpoint.pool as unknown as Record<symbol, { report?: () => Promise<NamedReport> }>
          )[Symbol.for("okm.statements")];
          const one = await found?.report?.();
          if (one === undefined) continue;
          if (one.mode === "named") sum.mode = "named";
          if (BREAKER_RANK[one.breaker] > BREAKER_RANK[sum.breaker]) sum.breaker = one.breaker;
          sum.routed.named += one.routed.named;
          sum.routed.unnamed += one.routed.unnamed;
          sum.routed.fallback += one.routed.fallback;
          for (const [key, count] of Object.entries(one.unnamedBecause)) {
            because[key] = (because[key] ?? 0) + count;
          }
        }
        return { ...sum, unnamedBecause: because };
      },
    },
  });
}

/**
 * A client that forces one route. It does not own the pools.
 *
 * @param schema - The same schema as the root
 * @param handle - The root session. Scoped clients share it
 * @param router - The shared router
 * @param shared - Logger, timeouts, and catalog options
 * @param route - `"primary"` or `"replica"`. Anything else is OKM1120
 * @returns A client with no `close` and no `route`
 */
function derive<S extends QuerySchema, C extends { readonly hook: SchemaHook } | undefined>(
  schema: S,
  handle: Handle,
  router: DriverPool,
  shared: Omit<ClientOpts, "ownsPool">,
  route: unknown,
): Omit<Connected<S, C>, "close"> {
  const name = readRoute(route);
  const client = createClient(schema, force(handle, router, name), {
    ...shared,
    ownsPool: false,
  }) as unknown as Connected<S, C>;
  delete (client as { close?: unknown }).close;
  return instrument(client, handle, name);
}

/**
 * Injects `route` into every statement. `reserve` on a replica scope is OKM1840.
 *
 * @param handle - Used when a call has no options slot, such as `stream`
 * @param router - The shared router
 * @param route - The forced route
 * @returns A pool that does not close the endpoints
 */
function force(handle: Handle, router: DriverPool, route: RouteName): DriverPool {
  const pool: DriverPool & { forcedRoute: RouteName } = {
    forcedRoute: route,
    capabilities: router.capabilities,
    execute: (text, params, options) => router.execute(text, params, { ...options, route }),
    batch: (statements, options) => router.batch(statements, { ...options, route }),
    stats: () => router.stats(),
    close: () => Promise.resolve(),
  };
  // A forced primary reads one server, so `watch` may compare its WAL positions.
  if (handle.hasReplicas && route === "replica") markRouted(pool);
  if (router.reserve !== undefined) {
    pool.reserve = () => {
      if (route === "replica") replicaRefused();
      return router.reserve!();
    };
  }
  if (router.describe !== undefined) {
    pool.describe = async (text, params) => {
      const choice = await choose(handle, text, route);
      tell(handle, {
        op: choice.op,
        endpoint: choice.endpoint.name,
        reason: choice.reason,
      });
      if (choice.endpoint.pool.describe !== undefined) {
        return choice.endpoint.pool.describe(text, params);
      }
      return router.describe!(text, params);
    };
  }
  if (router.stream !== undefined) {
    pool.stream = (text, params) => readStream(handle, text, route, params, router);
  }
  if (router.listen !== undefined) {
    pool.listen = (channel, onNotify) => {
      if (route === "replica") replicaRefused();
      return router.listen!(channel, onNotify);
    };
  }
  if (router.outcome !== undefined) pool.outcome = (id, timeout) => router.outcome!(id, timeout);
  if (router.cancel !== undefined) pool.cancel = () => router.cancel!();
  const unit = (router as RlsRouted).okmReadOnlyUnit;
  const stream = (router as RlsRouted).okmReadOnlyStream;
  const forced = pool as RlsRouted;
  if (unit !== undefined) {
    forced.okmReadOnlyUnit = (text, params, prelude, options) =>
      unit(text, params, prelude, { ...options, route });
  }
  if (stream !== undefined) {
    forced.okmReadOnlyStream = (text, params, prelude, options) =>
      stream(text, params, prelude, { ...options, route });
  }
  return pool;
}

type RlsPrelude = Pick<Statement, "text" | "params">;

type RlsRouted = DriverPool & {
  okmEndpoints?: () => readonly {
    readonly name: string;
    readonly generation: number;
    readonly pool: DriverPool;
  }[];
  okmReadOnlyUnit?: (
    text: string,
    params: readonly WireValue[] | undefined,
    prelude: RlsPrelude,
    options: ExecuteOptions | undefined,
  ) => Promise<ExecuteResult>;
  okmReadOnlyStream?: (
    text: string,
    params: readonly WireValue[] | undefined,
    prelude: RlsPrelude,
    options: ExecuteOptions | undefined,
  ) => AsyncIterable<readonly (readonly WireValue[])[]>;
};

async function readOnlyUnit(
  handle: Handle,
  text: string,
  params: readonly WireValue[] | undefined,
  prelude: RlsPrelude,
  options: ExecuteOptions | undefined,
): Promise<ExecuteResult> {
  if (handle.closed) closed();
  const choice = await resolve(handle, text, options);
  return attempt(handle, choice, async (endpoint) => {
    if (endpoint.pool.reserve === undefined) replicaReserve();
    const conn = await endpoint.pool.reserve();
    try {
      const statement = params === undefined ? { text } : { text, params };
      try {
        const [result] = await readUnit(conn, [prelude], [statement], strip(options));
        return result!;
      } catch (error) {
        const { mapScopeError } = await (scopePoolModule ??= import("./tenancy/scope-pool.js"));
        throw mapScopeError(prelude, error);
      }
    } finally {
      await conn.release();
    }
  });
}

function readOnlyStream(
  handle: Handle,
  text: string,
  params: readonly WireValue[] | undefined,
  prelude: RlsPrelude,
  options: ExecuteOptions | undefined,
): AsyncIterable<readonly (readonly WireValue[])[]> {
  return (async function* () {
    if (handle.closed) closed();
    const choice = await choose(handle, text, options?.route);
    tell(handle, {
      op: choice.op,
      endpoint: choice.endpoint.name,
      reason: choice.reason,
    });
    await callGuard(choice.endpoint);
    if (choice.endpoint.pool.reserve === undefined) replicaReserve();
    const conn = await choice.endpoint.pool.reserve();
    try {
      await conn.execute("begin read only");
      try {
        await conn.execute(prelude.text, prelude.params);
        await conn.execute(`declare okm_rls no scroll cursor for ${text}`, params);
        for (;;) {
          const chunk = await conn.execute("fetch 64 from okm_rls");
          if (chunk.rows.length === 0) break;
          yield chunk.rows;
        }
        await conn.execute("close okm_rls");
        await commitAndClear(conn);
      } catch (error) {
        await conn.execute("rollback").catch(() => undefined);
        const { mapScopeError } = await (scopePoolModule ??= import("./tenancy/scope-pool.js"));
        throw mapScopeError(prelude, error);
      }
    } finally {
      await conn.release();
    }
  })();
}

function replicaReserve(): never {
  throw new OkmError(
    "OKM1111",
    "Row-level security needs a driver that can reserve a connection.",
    {
      fix: {
        summary: "Use a Postgres driver that supports interactive transactions.",
      },
    },
  );
}

/** Classifies a statement from its text. A `with` stays on the primary. */
function classOf(text: string): RouteEvent["op"] {
  const head = text.trimStart().toLowerCase().replace(/\s+/g, " ");
  if (/^(begin|start transaction|commit|rollback|savepoint|release|set|reset)\b/.test(head)) {
    return "tx";
  }
  if (head.includes("pg_advisory")) return "lock";
  if (/\sfor (no key update|key share|update|share)\b/.test(head)) return "lock";
  if (
    /^(insert|update|delete|refresh|with|create|alter|drop|truncate|grant|revoke|comment|vacuum|analyze|reindex|copy)\b/.test(
      head,
    )
  ) {
    return "write";
  }
  return "read";
}

/**
 * Picks an endpoint.
 *
 * The consistency stage may check a replica's replay position. That check
 * finishes before this promise resolves.
 *
 * @param handle - Watermark, lag, and replica health
 * @param text - Statement text
 * @param route - Caller hint. Absent means classify
 * @returns The endpoint, the class, and the reason
 */
async function choose(handle: Handle, text: string, route: string | undefined): Promise<Choice> {
  if (route !== undefined && route !== "primary" && route !== "replica") {
    invalidOption(
      'route must be "primary" or "replica".',
      'Pass route: "primary" or route: "replica".',
    );
  }
  const op = classOf(text);
  const primary = handle.endpoints[0];
  if (primary === undefined) invalidOption("A topology needs one primary URL.", PRIMARY_FIX);
  // The dialect check is not a user read. It always uses the primary.
  if (text.trimStart().toLowerCase().startsWith("select current_setting")) {
    return {
      endpoint: primary,
      op: "read",
      reason: "primary-required",
      skipGuard: true,
    };
  }
  if (route === "replica" && op !== "read") replicaRefused();
  if (op !== "read") {
    return {
      endpoint: primary,
      op,
      reason: route === "primary" ? "constraint:primary" : "primary-required",
    };
  }
  if (route === "primary") return { endpoint: primary, op, reason: "constraint:primary" };
  if (handle.positionUnknown && handle.consistency === "session" && handle.hasReplicas) {
    if (route === "replica") noReplica(handle);
    if (handle.fallback === "error") fallbackRefused("position-unknown");
    return { endpoint: primary, op, reason: "fallback:position-unknown" };
  }
  const explicit = route === "replica";
  // A standby cannot read an unlogged table (0A000). The schema knows which they are.
  if (
    !explicit &&
    handle.hasReplicas &&
    (readsUnlogged(handle, text) || handle.refused.has(text))
  ) {
    if (handle.fallback === "error") fallbackRefused("unlogged");
    return { endpoint: primary, op, reason: "fallback:unlogged" };
  }
  const gated = await gate(handle, undefined, !explicit);
  const replica = pick(handle, gated.ready, !explicit);
  if (replica !== undefined) {
    return {
      endpoint: replica,
      op,
      reason: explicit ? "constraint:replica" : `auto:${replica.name}`,
      ...(explicit ? {} : { text }),
    };
  }
  if (explicit) noReplica(handle);
  if (handle.fallback === "error") fallbackRefused(gated.miss);
  return { endpoint: primary, op, reason: `fallback:${gated.miss}` };
}

/**
 * Yields rows from the endpoint chosen for `text`.
 *
 * @param handle - Watermark and replicas
 * @param text - Statement text
 * @param route - Forced route, or absent
 * @param params - Wire parameters
 * @param fallback - Pool whose stream runs when the chosen pool has none
 * @returns Row chunks
 */
async function* readStream(
  handle: Handle,
  text: string,
  route: string | undefined,
  params: readonly WireValue[] | undefined,
  fallback: DriverPool,
): AsyncGenerator<readonly (readonly WireValue[])[]> {
  const choice = await choose(handle, text, route);
  tell(handle, {
    op: choice.op,
    endpoint: choice.endpoint.name,
    reason: choice.reason,
  });
  const pool = choice.endpoint.pool.stream !== undefined ? choice.endpoint.pool : fallback;
  if (pool.stream === undefined) return;
  yield* pool.stream(text, params);
}

/**
 * Runs a read once, then once more on another eligible replica after a
 * connection failure. When that try also fails, an automatic read uses the
 * primary if fallback allows it. A replica constraint does not.
 *
 * @param handle - Notified of the choice
 * @param choice - Endpoint and reason
 * @param run - The pool call
 * @returns The statement result
 */
async function attempt(
  handle: Handle,
  choice: Choice,
  run: (endpoint: Endpoint) => Promise<Awaited<ReturnType<DriverPool["execute"]>>>,
): Promise<Awaited<ReturnType<DriverPool["execute"]>>> {
  tell(handle, {
    op: choice.op,
    endpoint: choice.endpoint.name,
    reason: choice.reason,
  });
  try {
    if (choice.skipGuard !== true) await callGuard(choice.endpoint);
    return await tracked(choice.endpoint, choice.op === "read", () => run(choice.endpoint));
  } catch (error) {
    const moved = await fromReplica(handle, choice, error, run);
    if (moved !== undefined) return moved;
    if (choice.pinned === true || choice.op !== "read" || !isUnreachable(error)) throw error;
    choice.endpoint.generation += 1;
    const next = await retryOf(handle, choice);
    if (next === undefined) throw error;
    tell(handle, {
      op: "read",
      endpoint: next.endpoint.name,
      reason: next.reason,
    });
    try {
      if (choice.skipGuard !== true) await callGuard(next.endpoint);
      return await tracked(next.endpoint, true, () => run(next.endpoint));
    } catch (retryError) {
      const again = await fromReplica(
        handle,
        { ...choice, endpoint: next.endpoint, reason: next.reason },
        retryError,
        run,
      );
      if (again !== undefined) return again;
      if (!isUnreachable(retryError) || next.endpoint.role !== "replica") throw retryError;
      next.endpoint.generation += 1;
      noteFailure(next.endpoint);
      if (next.reason.startsWith("constraint:") || handle.fallback === "error") throw retryError;
      const primary = handle.endpoints[0];
      if (primary === undefined) throw retryError;
      tell(handle, {
        op: "read",
        endpoint: primary.name,
        reason: "fallback:unhealthy",
      });
      if (choice.skipGuard !== true) await callGuard(primary);
      return tracked(primary, false, () => run(primary));
    }
  }
}

/** Remembers a statement a standby refused with 0A000, so the next one goes to the primary. */
function remember(handle: Handle, text: string): void {
  if (handle.refused.size >= REFUSED_CAP) {
    const oldest = handle.refused.values().next().value;
    if (oldest !== undefined) handle.refused.delete(oldest);
  }
  handle.refused.add(text);
}

/** What a replica's own failure is, and so what the primary's retry is called. */
type ReplicaFailure = { readonly reason: string; readonly wrote: boolean };

/** The standby cancelled the read to replay WAL. */
const CONFLICT: ReplicaFailure = { reason: "fallback:recovery-conflict", wrote: false };

/** SQLSTATEs that mean a standby cannot run this read, though the primary can. */
const REPLICA_CANNOT = new Set(["25006", "0A000", "55000", "42P01"]);

/**
 * Which group a replica's failure is in.
 *
 * A recovery conflict is 40001 from a standby, or 40P01 raised by
 * `CheckRecoveryConflictDeadlock`. A plain deadlock is the caller's. The
 * "replica can't" group is a read through a function that writes (25006) and
 * what a standby refuses or has not replayed yet. 25006 is a write once the
 * primary runs it.
 *
 * Cited as decision:replica-reads-need-a-proven-standby-and-its-conflicts-retry.
 *
 * @param error - What the replica threw
 * @returns The group, or `undefined` when the error is the read's own
 */
function replicaFailure(error: unknown): ReplicaFailure | undefined {
  const codes = errorCodes(error);
  if (codes.includes("40001")) return CONFLICT;
  if (codes.includes("40P01") && errorRoutines(error).includes("CheckRecoveryConflictDeadlock")) {
    return CONFLICT;
  }
  const refused = codes.find((code) => REPLICA_CANNOT.has(code));
  if (refused === undefined) return undefined;
  return { reason: "fallback:replica-refused", wrote: refused === "25006" };
}

/**
 * Runs an automatic read once on the primary after its replica failed in a way
 * only a replica does. Neither group counts toward the circuit.
 *
 * A pinned read, a replica constraint, and `Fallback.error` keep the error.
 * A read that fails on the primary too returns the primary's error.
 *
 * @param handle - Notified of the move, and its watermark raised after a write
 * @param choice - The endpoint that failed
 * @param error - What it threw
 * @param run - The pool call
 * @returns The primary's result, or `undefined` when the read does not move
 */
async function fromReplica(
  handle: Handle,
  choice: Choice,
  error: unknown,
  run: (endpoint: Endpoint) => Promise<Awaited<ReturnType<DriverPool["execute"]>>>,
): Promise<Awaited<ReturnType<DriverPool["execute"]>> | undefined> {
  if (choice.pinned === true || choice.op !== "read" || choice.endpoint.role !== "replica") {
    return undefined;
  }
  if (choice.reason.startsWith("constraint:") || handle.fallback === "error") return undefined;
  const failure = replicaFailure(error);
  const primary = handle.endpoints[0];
  if (failure === undefined || primary === undefined) return undefined;
  if (choice.text !== undefined && errorCodes(error).includes("0A000")) {
    remember(handle, choice.text);
  }
  tell(handle, { op: "read", endpoint: primary.name, reason: failure.reason });
  if (choice.skipGuard !== true) await callGuard(primary);
  const result = await tracked(primary, false, () => run(primary));
  if (failure.wrote) await noteWrite(handle, primary.pool);
  return result;
}

/**
 * Runs the row-level security guard on this endpoint, when one is installed.
 *
 * A schema that does not use `rlsTenancy` leaves the property unset.
 *
 * @param endpoint - The endpoint about to run the statement
 */
function callGuard(endpoint: Endpoint): Promise<void> {
  const guard = (
    endpoint.pool as {
      okmGuard?: (input: {
        readonly name: string;
        readonly generation: number;
        readonly pool: DriverPool;
      }) => Promise<void>;
    }
  ).okmGuard;
  if (guard === undefined) return Promise.resolve();
  return guard({
    name: endpoint.name,
    generation: endpoint.generation,
    pool: endpoint.pool,
  });
}

/** Chain depth the unreachable check walks. A driver wraps once or twice. */
const CHAIN_DEPTH = 8;

/**
 * Reports whether a read failed because its endpoint refused or dropped the connection (QA-M1).
 *
 * Looks through `cause`, through a Neon HTTP `sourceError`, through an
 * `ErrorEvent`'s `error`, through each entry of an `AggregateError`'s `errors`
 * (one per address on a failed connect), and through nested `code` and `errno`.
 * Bun.sql sends only its own `ERR_POSTGRES_CONNECTION_*` code. `ConnectionRefused`
 * is Bun's fetch code. A cycle or a chain past {@link CHAIN_DEPTH} stops the walk.
 * Lives here so the startup graph keeps the shallow check.
 *
 * @param error - Caught value
 * @returns True when the next endpoint should be tried
 */
function isUnreachable(error: unknown): boolean {
  return anyNode(error, unreachableNode);
}

/**
 * Walks an error and what it wraps until `test` accepts a node.
 *
 * @param error - Caught value
 * @param test - Looks at one node of the chain
 * @returns True when a node passed
 */
function anyNode(error: unknown, test: (node: object) => boolean): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (typeof value !== "object" || value === null || depth > CHAIN_DEPTH) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    if (test(value)) return true;
    if (visit(Reflect.get(value, "cause"), depth + 1)) return true;
    if (visit(Reflect.get(value, "sourceError"), depth + 1)) return true;
    if (visit(Reflect.get(value, "error"), depth + 1)) return true;
    const errors: unknown = Reflect.get(value, "errors");
    return Array.isArray(errors) && errors.some((item) => visit(item, depth + 1));
  };
  return visit(error, 0);
}

/** Every SQLSTATE-like string on the chain, from `sqlstate`, `code`, and `errno`. */
function errorCodes(error: unknown): string[] {
  const found: string[] = [];
  anyNode(error, (node) => {
    for (const key of ["sqlstate", "code", "errno"] as const) {
      const code: unknown = Reflect.get(node, key);
      if (typeof code === "string" && code.length > 0) found.push(code);
    }
    return false;
  });
  return found;
}

/** Every server `routine` (the source function that raised the error) on the chain. */
function errorRoutines(error: unknown): string[] {
  const found: string[] = [];
  anyNode(error, (node) => {
    const routine: unknown = Reflect.get(node, "routine");
    if (typeof routine === "string") found.push(routine);
    return false;
  });
  return found;
}

/**
 * Reports whether one node of the chain is an unreachable connection by its own fields.
 *
 * @param node - One error in the chain
 * @returns True for a connection SQLSTATE, errno or code, or a Bun.sql connection code
 */
function unreachableNode(node: object): boolean {
  for (const key of ["sqlstate", "code", "errno"] as const) {
    const code: unknown = Reflect.get(node, key);
    if (typeof code !== "string" || code.length === 0) continue;
    if (isConnectionSqlstate(code) || isConnectionErrno(code)) return true;
    if (code.startsWith("ERR_POSTGRES_CONNECTION_")) return true;
    if (code === "ConnectionRefused") return true;
    if (code === "ERR_POSTGRES_IDLE_TIMEOUT" || code === "ERR_POSTGRES_LIFETIME_TIMEOUT") {
      return true;
    }
  }
  return false;
}

/**
 * Counts an in-flight replica statement and times a successful read.
 *
 * The counter moves before the first await so a concurrent choose sees it.
 *
 * @param endpoint - Where the statement runs
 * @param time - Record round-trip time when the call succeeds
 * @param run - The pool call
 * @returns The statement result
 */
async function tracked(
  endpoint: Endpoint,
  time: boolean,
  run: () => Promise<Awaited<ReturnType<DriverPool["execute"]>>>,
): Promise<Awaited<ReturnType<DriverPool["execute"]>>> {
  const replica = endpoint.role === "replica";
  if (replica) endpoint.inflight += 1;
  const started = replica && time ? performance.now() : 0;
  try {
    const result = await run();
    if (replica) servedBy.set(result, endpoint.name);
    if (replica && time) observe(endpoint, performance.now() - started);
    return result;
  } finally {
    if (replica) endpoint.inflight -= 1;
  }
}

/** The next eligible replica, or the primary when an automatic read may fall back. */
async function retryOf(handle: Handle, choice: Choice): Promise<Choice | undefined> {
  if (choice.endpoint.role === "replica") noteFailure(choice.endpoint);
  const explicit = choice.reason.startsWith("constraint:");
  const gated = await gate(handle, choice.endpoint, !explicit);
  const replica = pick(handle, gated.ready, !explicit);
  if (replica !== undefined) {
    return {
      endpoint: replica,
      op: "read",
      reason: explicit ? "constraint:replica" : `auto:${replica.name}`,
    };
  }
  if (explicit) return undefined;
  if (handle.fallback === "error") fallbackRefused(gated.miss);
  const primary = handle.endpoints[0];
  if (primary === undefined) return undefined;
  return { endpoint: primary, op: "read", reason: `fallback:${gated.miss}` };
}

/**
 * Replicas that can take this read, in config order.
 *
 * Health keeps a closed circuit. Consistency and lag may check a replay
 * position. Capacity skips a saturated pool. `route: "replica"` does not
 * apply capacity. `except` is the replica a connection failure just left.
 * The shared scratch array is cleared before any await.
 *
 * @param handle - Endpoints, watermark, and the reused list
 * @param except - Skip this replica
 * @param capacity - Apply the saturation check
 * @returns The candidates, and why the list is empty
 */
async function gate(
  handle: Handle,
  except: Endpoint | undefined,
  capacity: boolean,
): Promise<{ readonly ready: Endpoint[]; readonly miss: string }> {
  const healthy = takeHealthy(handle, except);
  if (healthy.length === 0) return { ready: healthy, miss: emptyReason(handle, capacity) };
  const lagged = await consistent(handle, healthy);
  if (lagged.length === 0) return { ready: lagged, miss: "behind" };
  if (!capacity) return { ready: lagged, miss: "behind" };
  const room: Endpoint[] = [];
  for (const endpoint of lagged) {
    if (!saturated(endpoint)) room.push(endpoint);
  }
  if (room.length === 0) return { ready: room, miss: "saturated" };
  return { ready: room, miss: "behind" };
}

/** A closed circuit, a server that said it is a standby, and the primary's own cluster. */
function eligible(endpoint: Endpoint): boolean {
  return endpoint.circuit === "closed" && endpoint.standby && !endpoint.foreign;
}

/**
 * Copies eligible replicas off the shared scratch list.
 *
 * The scratch list is empty again before the caller awaits.
 *
 * @param handle - Endpoints and the reused list
 * @param except - Skip this replica
 * @returns A private list
 */
function takeHealthy(handle: Handle, except: Endpoint | undefined): Endpoint[] {
  const scratch = handle.scratch;
  scratch.length = 0;
  for (const endpoint of handle.endpoints) {
    if (endpoint.role !== "replica" || endpoint === except || !eligible(endpoint)) continue;
    scratch.push(endpoint);
  }
  const copy = scratch.slice();
  scratch.length = 0;
  return copy;
}

/**
 * Consistency and lag.
 *
 * A cached replay position that already satisfies the watermark and `maxLag`
 * needs no round trip. Otherwise one on-demand check runs, through the same
 * seam as the probe, and then the next candidate.
 *
 * @param handle - Watermark, primary position, and `maxLag`
 * @param healthy - Replicas whose circuit is closed. Not the shared scratch list
 * @returns The replicas that satisfy the watermark and `maxLag`
 */
async function consistent(handle: Handle, healthy: Endpoint[]): Promise<Endpoint[]> {
  if (!filters(handle)) return healthy;
  const kept: Endpoint[] = [];
  for (const endpoint of healthy) {
    if (freshEnough(handle, endpoint)) {
      kept.push(endpoint);
      continue;
    }
    if (!endpoint.position) continue;
    try {
      applySample(endpoint, await readPosition(handle, endpoint));
    } catch (error) {
      if (error instanceof OkmError) throw error;
      noteFailure(endpoint);
      continue;
    }
    if (eligible(endpoint) && freshEnough(handle, endpoint)) kept.push(endpoint);
  }
  return kept;
}

/** Whether this read has a watermark or a lag ceiling to apply. */
function filters(handle: Handle): boolean {
  if (handle.maxLag !== undefined) return true;
  return handle.consistency === "session" && handle.watermark !== undefined;
}

/** The cached position already satisfies the watermark and `maxLag`. */
function freshEnough(handle: Handle, endpoint: Endpoint): boolean {
  return coversWatermark(handle, endpoint) && coversLag(handle, endpoint);
}

/** A session watermark is met when the cached replay position has reached it. */
function coversWatermark(handle: Handle, endpoint: Endpoint): boolean {
  if (handle.consistency !== "session" || handle.watermark === undefined) return true;
  if (!endpoint.position) return false;
  const replay = endpoint.replayPos;
  if (replay === undefined) return false;
  return replay >= handle.watermark;
}

/** `maxLag` is met. A caught-up replica has lag zero. */
function coversLag(handle: Handle, endpoint: Endpoint): boolean {
  const lag = handle.maxLag;
  if (lag === undefined) return true;
  if (!endpoint.position) return false;
  if (lag.kind === "bytes") {
    const diff = byteLag(handle, endpoint);
    return diff !== null && diff <= lag.bytes;
  }
  const ms = timeLag(handle, endpoint);
  return ms !== null && ms <= lag.ms;
}

/**
 * A pool with no idle connection, at its configured max, and at least one waiter.
 *
 * No `max` means the ceiling is unknown, so the replica is not treated as saturated.
 *
 * @param endpoint - Replica under consideration
 * @returns Whether an automatic read should skip it
 */
function saturated(endpoint: Endpoint): boolean {
  const max = endpoint.max;
  if (max === undefined) return false;
  const stats: DriverStats = endpoint.pool.stats();
  return stats.idle === 0 && stats.waiting > 0 && stats.size >= max;
}

/**
 * Why an automatic read found nobody to run on.
 *
 * @param handle - Configured endpoints
 * @param capacity - Whether saturation counts
 * @returns The `fallback:` suffix
 */
function emptyReason(handle: Handle, capacity: boolean): string {
  let replicas = 0;
  let healthy = 0;
  let room = 0;
  for (const endpoint of handle.endpoints) {
    if (endpoint.role !== "replica") continue;
    replicas += 1;
    if (!eligible(endpoint)) continue;
    healthy += 1;
    if (!capacity || !saturated(endpoint)) room += 1;
  }
  if (replicas === 0) return "no-replicas";
  if (healthy === 0) return "unhealthy";
  if (capacity && room === 0) return "saturated";
  return "unhealthy";
}

/**
 * One replica from `candidates`, using the handle's strategy.
 *
 * A custom function runs only for an automatic read with two or more
 * candidates. One candidate skips the call. Weights are positive: P60 rejects
 * `0` at connect, so `weighted` only sees those.
 *
 * @param handle - Strategy and round-robin cursor
 * @param candidates - Pipeline output, in config order
 * @param automatic - `false` for `route: "replica"` and `route("replica")`
 * @returns The replica, or `undefined` when the pipeline kept none
 */
function pick(
  handle: Handle,
  candidates: readonly Endpoint[],
  automatic: boolean,
): Endpoint | undefined {
  if (candidates.length === 0) return undefined;
  const select = handle.select;
  if (typeof select === "function") {
    if (!automatic || candidates.length < 2) return candidates[0];
    return fromSelect(handle, select, candidates);
  }
  if (select === "roundRobin") return roundRobin(handle, candidates);
  if (select === "leastConnections") return leastConnections(candidates);
  if (select === "latencyAware") return latencyAware(candidates);
  return weighted(handle, candidates);
}

/**
 * Smooth weighted round-robin (nginx).
 *
 * Current weight increases by the configured weight. The largest current
 * weight wins, then loses the total of the weights that took part. A replica
 * that did not take part has its current weight cleared, so a value left over
 * from an earlier round cannot put it first when it becomes eligible again.
 * Equal weights rotate in config order. Every weight is positive.
 *
 * @param handle - Endpoints, including ones the pipeline left out
 * @param candidates - Eligible replicas, at least one
 * @returns The winner
 */
function weighted(handle: Handle, candidates: readonly Endpoint[]): Endpoint {
  const live = new Set(candidates);
  for (const endpoint of handle.endpoints) {
    if (endpoint.role === "replica" && !live.has(endpoint)) endpoint.current = 0;
  }
  const first = candidates[0];
  if (first === undefined) throw new Error("selection saw no candidate");
  let best = first;
  let total = 0;
  for (const endpoint of candidates) {
    endpoint.current += endpoint.weight;
    total += endpoint.weight;
    if (endpoint.current > best.current) best = endpoint;
  }
  best.current -= total;
  return best;
}

/**
 * Next replica after the previous pick, ignoring weights.
 *
 * @param handle - Remembers the previous replica
 * @param candidates - Eligible replicas, in config order
 * @returns The next replica
 */
function roundRobin(handle: Handle, candidates: readonly Endpoint[]): Endpoint {
  const next = after(handle, handle.rrLast, candidates);
  handle.rrLast = next;
  return next;
}

/**
 * The candidate that follows `last` in config order, wrapping around.
 *
 * @param handle - Full endpoint list, primary included
 * @param last - Previous pick. Absent on the first call
 * @param candidates - Who may be chosen now
 * @returns That replica
 */
function after(
  handle: Handle,
  last: Endpoint | undefined,
  candidates: readonly Endpoint[],
): Endpoint {
  const first = candidates[0];
  if (first === undefined) throw new Error("selection saw no candidate");
  if (last === undefined) return first;
  const start = handle.endpoints.indexOf(last);
  if (start === -1) return first;
  for (let step = 1; step <= handle.endpoints.length; step += 1) {
    const endpoint = handle.endpoints[(start + step) % handle.endpoints.length];
    if (endpoint !== undefined && candidates.includes(endpoint)) return endpoint;
  }
  return first;
}

/**
 * Fewest in-flight statements. Ties stay with the earlier replica.
 *
 * @param candidates - Eligible replicas, in config order
 * @returns The replica
 */
function leastConnections(candidates: readonly Endpoint[]): Endpoint {
  let best = candidates[0];
  if (best === undefined) throw new Error("selection saw no candidate");
  for (let index = 1; index < candidates.length; index += 1) {
    const endpoint = candidates[index];
    if (endpoint !== undefined && endpoint.inflight < best.inflight) best = endpoint;
  }
  return best;
}

/**
 * Lowest EWMA. A replica with no sample loses to one that has one.
 * Ties stay with the earlier replica.
 *
 * @param candidates - Eligible replicas, in config order
 * @returns The replica
 */
function latencyAware(candidates: readonly Endpoint[]): Endpoint {
  let best = candidates[0];
  if (best === undefined) throw new Error("selection saw no candidate");
  for (let index = 1; index < candidates.length; index += 1) {
    const endpoint = candidates[index];
    if (endpoint !== undefined && lowerLatency(endpoint, best)) best = endpoint;
  }
  return best;
}

/** `endpoint` has a strictly better sample than `best`. */
function lowerLatency(endpoint: Endpoint, best: Endpoint): boolean {
  if (endpoint.latencyMs === null) return false;
  if (best.latencyMs === null) return true;
  return endpoint.latencyMs < best.latencyMs;
}

/**
 * Runs a custom select.
 *
 * An {@link OkmError} throw keeps its kind. Any other throw becomes kind
 * `invalid` with that value as `cause`, so the client does not map it as a
 * driver error.
 *
 * @param handle - Supplies each candidate's byte lag
 * @param select - The caller's function
 * @param candidates - Two or more replicas
 * @returns The replica it named
 */
function fromSelect(
  handle: Handle,
  select: (
    candidates: readonly ReplicaCandidate[],
    ctx: ReplicaSelectContext,
  ) => ReplicaCandidate | string,
  candidates: readonly Endpoint[],
): Endpoint {
  const endpoints = candidates.slice();
  const offered: ReplicaCandidate[] = [];
  for (const endpoint of endpoints) {
    offered.push({
      name: endpoint.name,
      weight: endpoint.weight,
      inflight: endpoint.inflight,
      latencyMs: endpoint.latencyMs,
      lag: byteLagNumber(handle, endpoint),
    });
  }
  let returned: unknown;
  try {
    returned = select(offered, { op: "read" });
  } catch (error) {
    if (error instanceof OkmError) throw error;
    const message = error instanceof Error ? error.message : "routing.select threw.";
    throw new OkmError("invalid", message, { kind: "invalid", cause: error });
  }
  if (typeof returned === "string") {
    const endpoint = endpoints.find((item) => item.name === returned);
    if (endpoint !== undefined) return endpoint;
  } else if (offered.includes(returned as ReplicaCandidate)) {
    const index = offered.indexOf(returned as ReplicaCandidate);
    const endpoint = endpoints[index];
    if (endpoint !== undefined) return endpoint;
  }
  invalidOption(
    `routing.select returned ${shown(returned)}. It must return a candidate or its name.`,
    "Return one of the candidates you were given, or the name of one.",
  );
}

/** A short name for a value a custom select returned. */
function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "object") {
    const name: unknown = Reflect.get(value, "name");
    if (typeof name === "string") return `an object named ${JSON.stringify(name)}`;
    return "an object";
  }
  return typeof value;
}

/** Quoted SQL names of the tables a schema declares `unlogged`. */
function unloggedNames(schema: QuerySchema): readonly string[] {
  const names: string[] = [];
  for (const name in schema.model) {
    const model = schema.model[name];
    if (model?.unlogged === true) names.push(`"${model.sql.replaceAll('"', '""')}"`);
  }
  return names;
}

/** The statement names a table the schema declares unlogged. */
function readsUnlogged(handle: Handle, text: string): boolean {
  for (const quoted of handle.unlogged) {
    if (text.includes(quoted)) return true;
  }
  return false;
}

/** Counts a connection failure toward the circuit. */
function noteFailure(endpoint: Endpoint): void {
  endpoint.failures += 1;
  if (endpoint.failures >= CIRCUIT_AT) endpoint.circuit = "open";
}

/** Drops `route` and a stream pin before a driver sees the options. */
function strip(options: ExecuteOptions | undefined): ExecuteOptions | undefined {
  if (options === undefined) return undefined;
  if (!("route" in options) && !("pin" in options)) return options;
  const bag = options as ExecuteOptions & { readonly pin?: unknown };
  const { route: _route, pin: _pin, ...rest } = bag;
  if (rest.signal === undefined && rest.timeout === undefined && rest.replay === undefined) {
    return undefined;
  }
  return rest;
}

/**
 * The endpoint for this statement.
 *
 * A stream passes one `pin` for every batch. The first read writes the name.
 * Later reads use that endpoint and do not run selection again.
 *
 * @param handle - Pools and replica health
 * @param text - Statement text
 * @param options - Caller hint and the stream pin
 * @returns The endpoint, the class, and the reason
 */
async function resolve(
  handle: Handle,
  text: string,
  options: ExecuteOptions | undefined,
): Promise<Choice> {
  const pin = taken(options);
  if (pin?.name !== undefined) return held(handle, pin.name);
  const choice = await choose(handle, text, options?.route);
  if (pin !== undefined && choice.op === "read") {
    pin.name = choice.endpoint.name;
    return { ...choice, pinned: true };
  }
  return choice;
}

/** The stream pin on `options`, when this call is one batch of a stream. */
function taken(options: ExecuteOptions | undefined): { name?: string } | undefined {
  if (options === undefined || !("pin" in options)) return undefined;
  const pin = (options as { readonly pin?: unknown }).pin;
  if (typeof pin !== "object" || pin === null) return undefined;
  return pin as { name?: string };
}

/**
 * The endpoint a stream already chose.
 *
 * @param handle - Endpoints opened at connect
 * @param name - Name written after the first batch
 * @returns That endpoint, marked so a failure does not change targets
 */
function held(handle: Handle, name: string): Choice {
  for (const endpoint of handle.endpoints) {
    if (endpoint.name !== name) continue;
    return { endpoint, op: "read", reason: `stream:${name}`, pinned: true };
  }
  throw new OkmError("OKM1120", `stream() stays on ${name}. That target is not in this topology.`, {
    fix: {
      summary: "The first batch chose this target. Later batches do not move.",
    },
  });
}

/** Reads the commit position after a successful write, before the write's promise resolves. */
async function noteWrite(
  handle: Handle,
  runner: { execute(text: string): Promise<ExecuteResult> },
): Promise<void> {
  if (!tracks(handle)) return;
  const primary = handle.endpoints[0];
  if (primary === undefined || !primary.position) {
    markUnknown(handle);
    return;
  }
  try {
    const lsn = await readInsertLsn(handle, runner);
    if (lsn === undefined) {
      markUnknown(handle);
      return;
    }
    raiseWatermark(handle, lsn);
  } catch {
    markUnknown(handle);
  }
}

/** Sets `position unknown` and starts a new generation for in-flight probes. */
function markUnknown(handle: Handle): void {
  handle.positionUnknown = true;
  handle.unknownEpoch += 1;
}

/** Session consistency with replicas configured. `"eventual"` and a lone primary do not track. */
function tracks(handle: Handle): boolean {
  return handle.hasReplicas && handle.consistency === "session";
}

/** WAL page size and segment size in bytes. */
type WalPages = {
  readonly page: bigint;
  readonly segment: bigint;
};

/**
 * `pg_current_wal_insert_lsn()` parsed as a bigint, or `undefined` when the row is empty.
 *
 * An idle primary can report the end of a page header, which holds no record.
 * That position is returned as the page start, so a replica that has replayed
 * every record is not behind it.
 */
async function readInsertLsn(
  handle: Handle,
  runner: { execute(text: string): Promise<ExecuteResult> },
): Promise<bigint | undefined> {
  const result = await runner.execute(INSERT_LSN_SQL);
  const text = result.rows[0]?.[0];
  if (text === null || text === undefined) return undefined;
  const lsn = parseLsn(text);
  if (lsn === undefined) return undefined;
  const pages = await readWalPages(handle, runner);
  return pages === null ? lsn : skipPageHeader(lsn, pages);
}

/**
 * Reads the WAL page and segment size once. `null` means the server does not say.
 *
 * A failed read is not remembered, so a later position read tries again, and
 * the position in hand is used as read.
 */
async function readWalPages(
  handle: Handle,
  runner: { execute(text: string): Promise<ExecuteResult> },
): Promise<WalPages | null> {
  if (handle.walPages !== undefined) return handle.walPages;
  try {
    const row = (await runner.execute(WAL_PAGES_SQL)).rows[0];
    handle.walPages = parseWalPages(row?.[0], row?.[1]);
    return handle.walPages;
  } catch {
    return null;
  }
}

/** Both sizes as bigints, or `null` when either is missing or the segment is not a whole number of pages. */
function parseWalPages(
  page: string | null | undefined,
  segment: string | null | undefined,
): WalPages | null {
  if (typeof page !== "string" || typeof segment !== "string") return null;
  if (!/^\d+$/.test(page) || !/^\d+$/.test(segment)) return null;
  const pages = { page: BigInt(page), segment: BigInt(segment) };
  if (pages.page === 0n || pages.segment < pages.page) return null;
  return pages.segment % pages.page === 0n ? pages : null;
}

/**
 * The page start when `lsn` is exactly the end of that page's header.
 *
 * The header is 24 bytes, or 40 on the first page of a segment. Every other
 * position, including one byte past the header, is returned as it is.
 *
 * @param lsn - Primary insert position
 * @param pages - Page and segment size of the primary
 * @returns `lsn`, or the start of its page
 */
function skipPageHeader(lsn: bigint, pages: WalPages): bigint {
  const header = lsn % pages.segment < pages.page ? LONG_PAGE_HEADER : SHORT_PAGE_HEADER;
  return lsn % pages.page === header ? lsn - header : lsn;
}

/** Moves the primary insert LSN forward. */
function notePrimary(handle: Handle, lsn: bigint): void {
  if (handle.primaryLsn === undefined || lsn > handle.primaryLsn) handle.primaryLsn = lsn;
}

/**
 * Moves the watermark forward and clears `position unknown`.
 *
 * A smaller reading is ignored. The primary insert LSN moves with it.
 *
 * @param handle - Client-wide watermark
 * @param lsn - A position read after a commit, or a recovering primary probe
 */
function raiseWatermark(handle: Handle, lsn: bigint): void {
  notePrimary(handle, lsn);
  if (handle.watermark === undefined || lsn > handle.watermark) handle.watermark = lsn;
  handle.positionUnknown = false;
}

/** Primary insert LSN minus the replica replay LSN. Zero when the replica has caught up. */
function byteLag(handle: Handle, endpoint: Endpoint): bigint | null {
  const primary = handle.primaryLsn;
  const replay = endpoint.replayPos;
  if (primary === undefined || replay === undefined) return null;
  if (replay >= primary) return 0n;
  return primary - replay;
}

/** Byte lag as a number, or `null` when either position is unknown. */
function byteLagNumber(handle: Handle, endpoint: Endpoint): number | null {
  const diff = byteLag(handle, endpoint);
  if (diff === null) return null;
  if (diff > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER;
  return Number(diff);
}

/**
 * Time lag in milliseconds.
 *
 * Zero when the replica's replay position has reached the primary. Otherwise
 * the age of the replica's replay timestamp. `null` when that timestamp is unknown.
 *
 * @param handle - Primary insert LSN
 * @param endpoint - Replay position and timestamp
 * @returns The lag, or `null`
 */
function timeLag(handle: Handle, endpoint: Endpoint): number | null {
  const primary = handle.primaryLsn;
  const replay = endpoint.replayPos;
  if (primary === undefined || replay === undefined) return null;
  if (replay >= primary) return 0;
  if (endpoint.replayAt === null) return null;
  const lag = Date.now() - endpoint.replayAt;
  return lag < 0 ? 0 : lag;
}

/** `X/Y` hex LSN as a bigint. Anything else is undefined. */
function parseLsn(text: string): bigint | undefined {
  const match = /^([0-9A-Fa-f]+)\/([0-9A-Fa-f]+)$/.exec(text.trim());
  const high = match?.[1];
  const low = match?.[2];
  if (high === undefined || low === undefined) return undefined;
  return (BigInt(`0x${high}`) << 32n) + BigInt(`0x${low}`);
}

/** A timestamp string as epoch milliseconds. */
function parseTime(text: string): number | undefined {
  const direct = Date.parse(text);
  if (!Number.isNaN(direct)) return direct;
  const iso = Date.parse(text.replace(" ", "T"));
  if (!Number.isNaN(iso)) return iso;
  return undefined;
}

/** `COMMIT`, a full `ROLLBACK`, or anything else (including `ROLLBACK TO`). */
function controlKind(text: string): "commit" | "rollback" | "other" {
  const head = text.trimStart().toLowerCase().replace(/\s+/g, " ");
  if (/^commit\b/.test(head)) return "commit";
  if (/^rollback\b/.test(head) && !/^rollback\s+to\b/.test(head)) return "rollback";
  return "other";
}

/**
 * Watches a reserved connection.
 *
 * A write inside the transaction is pending until `COMMIT`. The position is
 * read on this connection after that commit succeeds. `ROLLBACK` drops the
 * pending write. `ROLLBACK TO` does not.
 *
 * @param handle - Client-wide watermark
 * @param conn - The reserved connection
 * @returns The connection `tx()` holds
 */
function wrap(handle: Handle, conn: DriverConnection): DriverConnection {
  let pending = false;
  const wrapped: DriverConnection = {
    execute: async (text, params, options) => {
      if (options?.route === "replica") replicaRefused();
      const result = await conn.execute(text, params, strip(options));
      const kind = controlKind(text);
      if (kind === "commit") {
        if (pending) {
          pending = false;
          await noteWrite(handle, conn);
        }
      } else if (kind === "rollback") {
        pending = false;
      } else if (classOf(text) === "write") {
        pending = true;
      }
      return result;
    },
    batch: async (statements, options) => {
      if (options?.route === "replica") replicaRefused();
      const result = await conn.batch(statements, strip(options));
      pending = true;
      return result;
    },
    release: () => conn.release(),
    ...(conn.cancel !== undefined ? { cancel: () => conn.cancel!() } : {}),
  };
  return forwardDiscard(wrapped, conn);
}

/** Calls `onRoute`. A throw is ignored. */
function tell(handle: Handle, event: RouteEvent): void {
  if (handle.onRoute === undefined) return;
  try {
    handle.onRoute(event);
  } catch {
    // The listener must not change the operation.
  }
}

/** `"primary"` or `"replica"`. */
function readRoute(route: unknown): RouteName {
  if (route === "primary" || route === "replica") return route;
  invalidOption(
    'route takes "primary" or "replica".',
    'Pass route("primary") or route("replica").',
  );
}

/** `routing.fallback`. Omitted means the primary absorbs an automatic read. */
function readFallback(value: unknown): "primary" | "error" {
  if (value === undefined) return "primary";
  const found = readTag(value, "~fallback", ["primary", "error"] as const);
  if (found !== undefined) return found;
  invalidOption(
    "routing.fallback must be Fallback.primary or Fallback.error.",
    'Pass Fallback.primary or Fallback.error from "okmodel/pg/topology".',
  );
}

/** The root `close()` has already shut the pools. */
function closed(): never {
  throw closedClient();
}

/** OKM1840. A replica cannot run this operation. */
function replicaRefused(): never {
  throw new OkmError("OKM1840", "This operation needs the primary.", {
    fix: {
      summary:
        "Run the operation on the primary. Writes, batch, locks, and tx() never go to a replica.",
    },
  });
}

/** OKM1843. `route: "replica"` does not read the primary. */
function noReplica(handle: Handle): never {
  if (handle.endpoints.some((endpoint) => endpoint.subscriber)) refuseSubscriber();
  throw new OkmError("OKM1843", "No replica is eligible. This call does not read the primary.", {
    fix: {
      summary: "Configure a replica or drop the route. This call does not read the primary.",
    },
  });
}

/** OKM1844. An automatic read will not use the primary. */
function fallbackRefused(why: string): never {
  throw new OkmError("OKM1844", `No replica is eligible (${why}) and fallback is error.`, {
    fix: {
      summary:
        "Restore a replica, or set fallback to primary if the primary should absorb the read.",
    },
  });
}

function truth(value: string | null | undefined): boolean {
  return value === "t" || value === "true" || value === "1";
}

function fields(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

export default connectTopology;
