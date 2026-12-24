/**
 * postgres.js adapter (`okmodel/pg/postgresjs`).
 *
 * One pool per `open` call. Plain `execute` uses the driver's pool directly,
 * so it does not take an extra checkout. `reserve` checks out one connection
 * and clears session state on release. `postgres` is a peer of this entry.
 */

import { stampSearchPath } from "./search-path.js";
import net from "node:net";
import postgres, { type ISql, type PendingQuery, type Sql } from "postgres";

import type {
  DriverPool,
  DriverPoolConfig,
  DriverStats,
  ExecuteResult,
  Notice,
  WireValue,
} from "../../contracts/driver.js";
import type { NamedFeature } from "../../contracts/feature.js";
import { namedMode, type Duration } from "../../contracts/option.js";
import { markPushDriver, POSTGRESJS_CAPABILITIES } from "../capabilities.js";
import { mapFailure, rejectClosed } from "../failure.js";
import type { BatchSession } from "./batch.js";
import {
  lazyNames,
  nextTransactionDepth,
  reportNames,
  runCall,
  stale,
  viaNames,
  type Names,
  type Watch,
} from "./call.js";
import { idleMs, readIdleTimeout } from "./idle-ms.js";
import { EMPTY_NOTICES, resultFrom } from "./result.js";

export { POSTGRESJS_CAPABILITIES as capabilities } from "../capabilities.js";

/** Options for {@link open}. */
export type PostgresJsConfig = DriverPoolConfig & {
  /** Connection URL for this endpoint. */
  readonly url: string;
  /**
   * How long a pool connection may sit unused before postgres.js closes it.
   *
   * A duration: a number of milliseconds, or digits and `ms`, `s`, `m`, `h`, or `d`.
   * Omitted means 30 seconds. `0` keeps idle connections until the pool closes.
   * The same parser as `connect({ idleTimeout })`.
   */
  readonly idleTimeout?: Duration;
  /**
   * Named prepared statements.
   *
   * Leave this out for the unnamed protocol. That default stays valid behind a
   * pooler in transaction mode. `named()` needs `max_prepared_statements` above 0 there, or it turns itself off.
   */
  readonly prepared?: NamedFeature;
  /** Session search path for every connection in the pool. */
  readonly searchPath?: string;
  /** TLS mode passed to postgres.js. */
  readonly ssl?: boolean | "require" | "allow" | "prefer" | "verify-full" | object;
  /**
   * SCRAM channel binding, passed as postgres.js `channel_binding`.
   *
   * Absent leaves the driver and `PGCHANNELBINDING`.
   */
  readonly channelBinding?: "disable" | "prefer" | "require";
};

/** Something an in-flight query can abort. */
export type Canceller = {
  cancel(): void;
};

type Pending = Canceller & Promise<unknown>;

/**
 * The postgres.js connection a query runs on.
 *
 * postgres.js sets `connection` on a query when it hands it to a connection.
 * `close()` stops the pool from routing new queries there and ends the
 * connection once it is idle. The pool opens a replacement on demand.
 */
type Retirable = { close(): unknown };

/** One `import()` for every call, so callbacks run in call order. Bun can reorder two `import()`s. */
let extra: Promise<typeof import("./postgres-extra.js")> | undefined;
const loadExtra = (): NonNullable<typeof extra> => (extra ??= import("./postgres-extra.js"));

/** Pool occupancy. Shared by execute and by a reserved connection. */
export type Counters = {
  reserved: number;
  busy: number;
  reservedBusy: number;
  waiting: number;
};

/** Notice slice shared by the pool. */
export type NoticeBuffer = {
  start(): number;
  since(start: number): readonly Notice[];
};

/** Fields the socket factory reads off the parsed postgres.js options. */
type SocketTarget = {
  readonly host: readonly string[];
  readonly port: readonly number[];
  readonly path?: string | false;
};

/**
 * Sockets this pool opened.
 *
 * A new socket is referenced, which keeps a finished script alive. The pool
 * unrefs them while nothing is in flight and refs them again for the next
 * call. A process that stays up for its own work keeps the connection.
 */
class PoolSockets {
  private readonly held: net.Socket[] = [];
  private busy = 0;
  private listeners = 0;
  private hostCursor = 0;

  /**
   * Opens one socket and remembers it.
   *
   * @param target - Host, port, and optional unix path from postgres.js
   * @returns The socket postgres.js should use
   */
  connect(target: SocketTarget): postgres.SocketLike {
    const path = typeof target.path === "string" ? target.path : undefined;
    const hosts = target.host;
    const ports = target.port;
    const index = hosts.length === 0 ? 0 : this.hostCursor % hosts.length;
    this.hostCursor += 1;
    const host = hosts[index] ?? "localhost";
    const port = ports[index] ?? ports[0] ?? 5432;
    const socket = path !== undefined ? net.connect(path) : net.connect(port, host);
    this.held.push(socket);
    // A connection retired after a cancel is replaced; do not keep its socket.
    socket.once("close", () => {
      const at = this.held.indexOf(socket);
      if (at !== -1) this.held.splice(at, 1);
    });
    // `net.Socket.end` also takes the `Uint8Array` form `SocketLike` names.
    return socket as unknown as postgres.SocketLike;
  }

  /**
   * Refs sockets for one call and unrefs them when it finishes.
   *
   * @param run - The call
   * @returns The call's result
   */
  occupy<T>(run: () => Promise<T>): Promise<T> {
    this.busy += 1;
    this.wake();
    return run().finally(() => {
      this.busy -= 1;
      this.park();
    });
  }

  /** Refcount for one execute/checkout/stream (`busy`) or `LISTEN` (`listeners`). */
  gate(key: "busy" | "listeners"): { enter(): void; leave(): void } {
    return {
      enter: () => {
        this[key] += 1;
        this.wake();
      },
      leave: () => {
        this[key] -= 1;
        this.park();
      },
    };
  }

  private wake(): void {
    for (const s of this.held) if (s.writable) s.ref();
  }

  private park(): void {
    if (this.busy > 0 || this.listeners > 0) return;
    for (const s of this.held) if (s.writable) s.unref();
  }
}

function driverOptions(
  config: PostgresJsConfig,
  state: {
    readonly max: number;
    readonly named: boolean;
    readonly plain: boolean;
    readonly idleSeconds: number;
    readonly notices: { push(notice: postgres.Notice): void };
    readonly sockets: PoolSockets;
  },
) {
  return {
    max: state.max,
    prepare: state.named,
    idle_timeout: state.idleSeconds,
    ...(state.plain ? { max_lifetime: null } : {}),
    connect_timeout: 5,
    backoff: () => 0.05 + Math.random() * 0.2,
    ...(state.plain ? { socket: (options: SocketTarget) => state.sockets.connect(options) } : {}),
    ...(config.ssl !== undefined ? { ssl: config.ssl } : {}),
    ...(config.channelBinding !== undefined ? { channel_binding: config.channelBinding } : {}),
    connection: {
      application_name: "okmodel",
      // A startup key, never `SET` or `options`: PgBouncer accepts it and it
      // cannot leak to another client. See decision:pin-datestyle-iso-and-check-the-other-decode-settings.
      DateStyle: "ISO",
      ...(config.searchPath !== undefined ? { search_path: config.searchPath } : {}),
    },
    onnotice(notice: postgres.Notice) {
      state.notices.push(notice);
    },
    ...(config.driver as object | undefined),
    // Merged, not replaced. postgres.js registers in order, so the wire entry wins an OID both name.
    types: { ...(config.driver?.["types"] as object | undefined), ...WIRE_TYPES },
  };
}

/** Keys the public `open()` takes. The URL parser may also set `channelBinding`. */
const PUBLIC_OPEN_KEYS = [
  "url",
  "max",
  "idleTimeout",
  "timeouts",
  "prepared",
  "searchPath",
  "ssl",
  "driver",
] as const;

/**
 * Refuses a key the public `open()` does not take.
 *
 * Called before a deferred open so the refusal is at the call. {@link open}
 * checks again, and that check allows `channelBinding`.
 *
 * @param config - What the public `open()` was given, without topology fields
 * @throws OKM1120 for an unknown key, `idleTimeoutMs`, or a bad `idleTimeout`
 */
export function acceptOpen(config: object): void {
  readIdleTimeout(config, PUBLIC_OPEN_KEYS);
}

/**
 * Opens a postgres.js pool for one endpoint.
 *
 * `idleTimeout` is a duration, the same as `connect()`. An unknown key,
 * including `idleTimeoutMs`, is OKM1120.
 *
 * @param config - URL, pool size, idle timeout, and TLS
 * @returns The pool
 * @throws OKM1120 for an unknown key or a bad `idleTimeout`
 */
export function open(config: PostgresJsConfig): DriverPool {
  const idle = readIdleTimeout(config, [...PUBLIC_OPEN_KEYS, "channelBinding"]);
  const max = config.max ?? 10;
  const acquireMs = config.timeouts?.acquire ?? 1e4;
  const counters: Counters = { reserved: 0, busy: 0, reservedBusy: 0, waiting: 0 };
  const poolInflight = new Set<Canceller>();
  const notices = noticeBuffer();
  let closed = false;
  const isClosed = (): boolean => closed;

  const named = namedMode(config.prepared, "open()") !== undefined;
  const names = named ? lazyNames("postgres.js") : undefined;
  // postgres.js keeps a referenced idle timer and a lifetime timer. Neither
  // object is reachable, so they cannot be unref'd. A plain pool opens its own
  // sockets and unrefs them while idle; `idleTimeout: 0` also skips the idle
  // timer so a finished script can exit without `close()`. The default is 30 s.
  // `ssl` still uses the driver's socket.
  const plain = config.ssl === undefined;
  const idleSeconds = idleMs(idle) / 1_000;
  const sockets = new PoolSockets();
  const opts = { max, named, plain, idleSeconds, notices, sockets };
  const make = (): Sql => postgres(config.url, driverOptions(config, opts));
  const root = new PgSession(
    make(),
    counters,
    "pool",
    poolInflight,
    isClosed,
    undefined,
    notices,
    names,
    acquireMs,
  );
  const held = {
    get sql() {
      return root.sql;
    },
    acquireMs,
    counters,
    isClosed,
    notices,
    names,
    poolInflight,
    searchPath: config.searchPath,
  };

  const opened: DriverPool = {
    capabilities: POSTGRESJS_CAPABILITIES,
    execute(text, params, options) {
      return sockets.occupy(() =>
        runCall(closed, options, (watch) => root.query(text, params, watch)),
      );
    },
    batch(statements, options) {
      return sockets.occupy(() =>
        loadExtra().then((mod) => mod.runBatch(held, statements, options)),
      );
    },
    reserve() {
      const gate = sockets.gate("busy");
      gate.enter();
      return loadExtra().then(
        (mod) => mod.holdCheckout(gate, () => mod.checkout(held)),
        (error: unknown) => {
          gate.leave();
          throw error;
        },
      );
    },
    describe: (text, params) =>
      sockets.occupy(() => loadExtra().then((mod) => mod.describe(root.sql, text, params))),
    stream(text, params) {
      const gate = sockets.gate("busy");
      return (async function* () {
        gate.enter();
        try {
          yield* (await loadExtra()).stream(root.sql, text, params);
        } finally {
          gate.leave();
        }
      })();
    },
    listen(channel, onNotify) {
      const gate = sockets.gate("listeners");
      gate.enter();
      return loadExtra().then(
        (mod) =>
          mod.holdListener(gate, async () => {
            const listening = await root.sql.listen(channel, onNotify);
            return async () => {
              await listening.unlisten();
            };
          }),
        (error: unknown) => {
          gate.leave();
          throw error;
        },
      );
    },
    outcome: (id, timeout) =>
      loadExtra().then((mod) =>
        mod.outcome(config.url, config.ssl, id, timeout, config.channelBinding),
      ),
    cancel() {
      for (const pending of poolInflight) pending.cancel();
    },
    stats: () => statsOf(counters, max),
    async close(graceMs = 5_000) {
      closed = true;
      // postgres.js destroys every connection at the timeout.
      await root.sql.end({ timeout: graceMs / 1_000 });
    },
  };
  if (names !== undefined) reportNames(opened, names);
  markPushDriver(opened, 1);
  Object.defineProperty(opened, Symbol.for("okm.driver.entry"), { value: "postgres" });
  return stampSearchPath(opened, config.searchPath);
}

export class PgSession<S extends ISql = Sql> implements BatchSession {
  readonly canCancel = true;
  private transactionDepth = 0;
  /** Current client. A storm rebuild assigns a new pool client here. */
  sql: S;
  private readonly counters: Counters;
  private readonly scope: "pool" | "reserved";
  private readonly local: Set<Canceller>;
  private readonly isClosed: () => boolean;
  private readonly shared: Set<Canceller> | undefined;
  private readonly notices: NoticeBuffer;
  private readonly names: Names | undefined;
  /** Pool acquire deadline. Absent on a reserved connection, which already has one. */
  private readonly acquireMs: number | undefined;
  /** Connections this reserved session sent a cancel to. The checkout closes them on release. */
  readonly retired = new Set<Retirable>();

  /**
   * @param sql - Root client or a reserved connection
   * @param counters - Pool counters
   * @param scope - Pool executes are not checkouts
   * @param local - In-flight queries this connection cancels
   * @param isClosed - Pool closed flag
   * @param shared - Pool-wide in-flight set for a reserved connection
   * @param notices - Notice buffer shared by the pool
   * @param acquireMs - Queue deadline for a pool session. Omitted on a reserved connection
   */
  constructor(
    sql: S,
    counters: Counters,
    scope: "pool" | "reserved",
    local: Set<Canceller>,
    isClosed: () => boolean,
    shared: Set<Canceller> | undefined,
    notices: NoticeBuffer,
    names: Names | undefined,
    acquireMs?: number,
  ) {
    this.sql = sql;
    this.counters = counters;
    this.scope = scope;
    this.local = local;
    this.isClosed = isClosed;
    this.shared = shared;
    this.notices = notices;
    this.names = names;
    this.acquireMs = acquireMs;
  }

  /** @inheritdoc */
  query(
    text: string,
    params: readonly WireValue[] | undefined,
    watch: Watch | undefined,
  ): Promise<ExecuteResult> {
    if (this.isClosed()) return rejectClosed();
    const refused = stale(watch);
    if (refused !== undefined) return refused;
    const start = this.notices.start();
    this.enter();
    const pending = send(this.sql, text, params, this.names);
    const queuedMs =
      this.acquireMs !== undefined && this.counters.reserved !== 0 ? this.acquireMs : undefined;
    if (watch === undefined) {
      const finish = (rows: unknown): ExecuteResult => {
        this.leave();
        this.note(text);
        return resultFrom(rows, this.notices.since(start));
      };
      if (queuedMs !== undefined) {
        return loadExtra().then((mod) => mod.bound(pending, queuedMs, finish));
      }
      return pending.then(finish, (error: unknown) => {
        this.leave();
        return loadExtra()
          .then((mod) => mapFailure(mod.placed(error, this.sql)))
          .then((mapped) => {
            throw mapped;
          });
      });
    }
    this.local.add(pending);
    this.shared?.add(pending);
    // PostgreSQL delivers a cancel to the backend, not to one statement. One that arrives after
    // the statement finished fails the next query on that connection with `57014`, so the
    // connection a cancel was sent to is closed. A pool statement closes it at once. A reserved
    // one closes it on release, because the transaction still needs it for `ROLLBACK`. A query
    // still waiting for a connection has none.
    const cancel = pending.cancel.bind(pending) as () => unknown;
    (pending as { cancel(): unknown }).cancel = () => {
      const connection = (pending as { connection?: Retirable }).connection;
      const answer = cancel();
      if (connection === undefined) return answer;
      if (this.scope === "pool") void connection.close();
      else this.retired.add(connection);
      return answer;
    };
    const onAbort = (): void => {
      pending.cancel();
    };
    if (watch.signal.aborted) onAbort();
    else watch.signal.addEventListener("abort", onAbort, { once: true });
    return loadExtra().then(
      (mod) =>
        mod.watchQuery(
          pending,
          watch,
          onAbort,
          {
            start,
            text,
            notices: this.notices,
            leave: () => {
              this.leave();
            },
            note: (sqlText) => {
              this.note(sqlText);
            },
            sql: this.sql,
            untrack: (item) => {
              this.local.delete(item);
              this.shared?.delete(item);
            },
          },
          queuedMs,
        ),
      (error: unknown) => {
        this.leave();
        this.local.delete(pending);
        this.shared?.delete(pending);
        watch.signal.removeEventListener("abort", onAbort);
        throw error;
      },
    );
  }

  /** @inheritdoc */
  inTransaction(): boolean {
    return this.transactionDepth > 0;
  }

  /** @inheritdoc */
  abandon(): void {
    this.transactionDepth = 0;
  }

  /**
   * Open transaction depth.
   *
   * @returns The depth. Zero means no transaction
   */
  depth(): number {
    return this.transactionDepth;
  }

  /** Aborts in-flight statements on this connection. */
  cancel(): void {
    for (const pending of this.local) pending.cancel();
  }

  private note(text: string): void {
    this.transactionDepth = nextTransactionDepth(this.transactionDepth, text);
  }

  private enter(): void {
    this.counters[this.scope === "pool" ? "busy" : "reservedBusy"] += 1;
  }

  private leave(): void {
    const k = this.scope === "pool" ? "busy" : "reservedBusy";
    this.counters[k] = Math.max(0, this.counters[k] - 1);
  }
}

/** The OID of `unknown`. The server infers the parameter's type from the statement, as it does for an untyped parameter. */
const UNKNOWN = 705;

/**
 * Sends one statement.
 *
 * A pool that names statements sends it through its gate: unnamed when the gate says so, and
 * once unnamed after a pooler refuses the name. The query the caller holds then stands for
 * whichever attempt is running, so a cancel reaches it.
 */
function send(
  sql: ISql,
  text: string,
  params: readonly WireValue[] | undefined,
  names: Names | undefined,
): Pending {
  if (names === undefined) return once(sql, text, params, false);
  let current: Pending | undefined;
  let cancelled = false;
  const attempt = (name: string | undefined): Pending => {
    current = once(sql, text, params, name !== undefined);
    if (cancelled) current.cancel();
    return current;
  };
  const pending = viaNames(
    names,
    text,
    params !== undefined && params.length > 0,
    attempt,
  ) as Pending;
  pending.cancel = () => {
    cancelled = true;
    return current?.cancel();
  };
  void Object.defineProperty(pending, "connection", {
    get: () => (current as { connection?: unknown } | undefined)?.connection,
  });
  return pending;
}

function once(
  sql: ISql,
  text: string,
  params: readonly WireValue[] | undefined,
  named: boolean,
): Pending {
  if (params === undefined || params.length === 0) {
    return asText(named ? sql.unsafe(text, [], { prepare: true }) : sql.unsafe(text));
  }
  return asText(
    sql.unsafe(text, named || !isWireText(params) ? asParams(params) : unknown(sql, params), {
      prepare: named,
    }),
  );
}

/** No parser for any column, so postgres.js keeps the server's text. */
const serverText = (): null => null;

/**
 * Reads a query's rows as arrays of the server's text, with `null` for SQL NULL.
 *
 * Not `.raw()`: that makes a `Buffer` for every cell, and the driver holds all of them until the
 * last row has arrived. `.transform(false)` keeps a `transform` from `driver` off the cells.
 *
 * @param query - A query that has not run
 * @returns The same query
 */
export function asText<T extends readonly object[]>(query: PendingQuery<T>) {
  return query.values().parsers(serverText).transform(false);
}

const asParams = (params?: readonly WireValue[]): string[] => (params ?? []) as unknown as string[];

/**
 * Whether every parameter is text or null, which is all a `WireValue` is.
 *
 * The contract says so, and the typed client keeps to it. A caller that hands the adapter a number,
 * a `Date`, an array or an object gets the statement it always got: postgres.js describes it first
 * and the type the server names picks the serializer.
 */
function isWireText(params: readonly unknown[]): boolean {
  for (const param of params) {
    if (param !== null && typeof param !== "string") return false;
  }
  return true;
}

/**
 * Types every parameter of an unnamed statement as `unknown`.
 *
 * postgres.js describes a statement first when a parameter has no type: Parse, Describe and Flush,
 * a wait for the answer, then Bind, Execute and Sync. A parameter given an OID is sent in the first
 * flight, so the statement is one round trip. `unknown` is what the server assumes for an untyped
 * parameter, and every value is wire text already, so the server reads each one as it did before.
 * An OID also picks the serializer, which for `unknown` is not the one the described type would
 * pick, so this runs only for a statement whose parameters are all text or null.
 */
function unknown(sql: ISql, params: readonly WireValue[]): string[] {
  return params.map((param) => sql.typed(param, UNKNOWN) as unknown as string);
}

const statsOf = (c: Counters, size: number): DriverStats => ({
  size,
  idle: Math.max(0, size - c.reserved - c.busy),
  inflight: c.busy + c.reservedBusy,
  waiting: c.waiting,
});

function noticeBuffer(): NoticeBuffer & { push(notice: postgres.Notice): void } {
  let notices: Notice[] | undefined;
  return {
    push(notice) {
      const severity = typeof notice.severity === "string" ? notice.severity : "";
      const message = typeof notice.message === "string" ? notice.message : "";
      const code = typeof notice.code === "string" && notice.code ? notice.code : undefined;
      (notices ??= []).push(code ? { severity, message, code } : { severity, message });
    },
    start: () => notices?.length ?? 0,
    since: (start) =>
      notices === undefined || notices.length === start ? EMPTY_NOTICES : notices.slice(start),
  };
}

function wire(to: number, from: number[]) {
  return { to, from, serialize: String, parse: String };
}

/**
 * Identity codecs. postgres.js rewrites wire text: boolean `"t"` is sent as
 * `f`, JSON is parsed, and dates become `Date`. Callers pass wire text.
 *
 * `unknown` is here so the driver knows the OID every parameter is typed as. For one it does not
 * know it loads `pg_type` before the statement, and opens a second connection while that runs
 * (decision:postgres-js-knows-type-705-so-a-first-call-loads-no-types).
 *
 * The keys carry a prefix so a caller's `types` entry of the same name is not replaced.
 */
const WIRE_TYPES = {
  okmUnknown: wire(UNKNOWN, [UNKNOWN]),
  okmNumber: wire(0, [21, 23, 26, 700, 701]),
  okmBoolean: wire(16, [16]),
  okmBytea: wire(17, [17]),
  okmJson: wire(114, [114, 3802]),
  okmDate: wire(1184, [1082, 1114, 1184]),
  okmBoolArray: wire(1000, [1000]),
  okmInt2Array: wire(1005, [1005]),
  okmInt4Array: wire(1007, [1007]),
  okmTextArray: wire(1009, [1009]),
  okmInt8Array: wire(1016, [1016]),
  okmNumericArray: wire(1231, [1231]),
  okmJsonbArray: wire(3807, [3807]),
};
