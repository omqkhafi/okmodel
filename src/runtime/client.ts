/**
 * Connected client: plan cache, one endpoint, and the read methods.
 *
 * `connect()` starts the dialect and `requires` checks. Queries wait for them.
 * The plan cache is per client and bounded.
 */

import { placeSchema } from "./place.js";
import { clientNamespace, recordedNamespace } from "./namespace.js";
import type { DriverPool, ExecuteOptions, WireValue } from "../contracts/driver.js";
import { readTimeout, type Duration } from "../contracts/option.js";
import type { GuardState } from "../contracts/guard.js";
import type { ClientFeature, NamedFeature } from "../contracts/feature.js";
import type { IdGenerators } from "../contracts/generator.js";
import {
  OkmError,
  isForeign,
  throwNamed,
  type ErrorStatuses,
  type OkmErrorOptions,
} from "../contracts/error.js";
import { refuseValue } from "../contracts/option.js";
import type { MapPostgresErrorOptions, MapPostgresErrorSchema } from "../dialects/pg/errors.js";
import type { PresetUse, QuerySchema, SchemaHook } from "../dialects/pg/model.js";
import {
  appliedRules,
  archiveRules,
  bindCall,
  compileCall,
  decodeResult,
  logicalIntent,
  readMarks,
  copiedReadKeys,
  readOptionNames,
  rejectKeys,
  type AppliedRule,
  type ArchiveView,
  type IncludeHooks,
  type Plan,
  type ReadCall,
  type ReadDone,
  type CallScope,
  type ReadOp,
} from "./plan.js";
import { notices } from "./hookm.js";
import type { SessionContext } from "./session/index.js";
import { poolConfig } from "./connect-options.js";
import { connectOutcome } from "./tx-outcome.js";
import type { EmitCarrier, QueryCarrier } from "./observe-types.js";
import type {
  CatalogArtifact,
  Connected,
  Hookm,
  Inspection,
  Limits,
  RoutingDecision,
  TableApi,
  TimeoutInput,
  Timeouts,
} from "./types.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let closedClientModule: Promise<typeof import("../contracts/closed-client.js")> | undefined;
let transactionModule: Promise<typeof import("./transaction.js")> | undefined;
let procedureModule: Promise<typeof import("./procedure.js")> | undefined;
let lockModule: Promise<typeof import("./lock.js")> | undefined;
let distinctModule: Promise<typeof import("./distinct.js")> | undefined;
let pageModule: Promise<typeof import("./page.js")> | undefined;
let aggregateModule: Promise<typeof import("./aggregate.js")> | undefined;
let treeModule: Promise<typeof import("./tree.js")> | undefined;
let syncModule: Promise<typeof import("./sync.js")> | undefined;
let batchModule: Promise<typeof import("./batch.js")> | undefined;
let rawModule: Promise<typeof import("./raw.js")> | undefined;
let listenOpenModule: Promise<typeof import("./listen-open.js")> | undefined;
let includeModule: Promise<typeof import("./include.js")> | undefined;
let presetsModule: Promise<typeof import("./presets.js")> | undefined;
let textSearchModule: Promise<typeof import("./text-search.js")> | undefined;
let pathsModule: Promise<typeof import("./paths.js")> | undefined;
let orderRelationModule: Promise<typeof import("./order-relation.js")> | undefined;
let windowModule: Promise<typeof import("./window.js")> | undefined;
let limitsModule: Promise<typeof import("./limits.js")> | undefined;
let paramLimitModule: Promise<typeof import("./param-limit.js")> | undefined;
let readStreamModule: Promise<typeof import("./read-stream.js")> | undefined;
let serverCheckModule: Promise<typeof import("./server-check.js")> | undefined;
let exposureModule: Promise<typeof import("./exposure.js")> | undefined;
let errorsModule: Promise<typeof import("../dialects/pg/errors.js")> | undefined;
let forbiddenModule: Promise<typeof import("../dialects/pg/forbidden.js")> | undefined;

let clientSeq = 1;

/** How many plans one client keeps. */
const PLAN_LIMIT = 64;

/** A client's connection state. The lazy read modules take it. */
export type Session = {
  /**
   * Which root client this session came from. `with()`, `for()`, and transaction sessions copy it.
   * A shared live read is keyed by it, so two clients on one pool never share rows.
   */
  readonly cid: number;
  readonly schema: QuerySchema;
  /** The catalog namespace: where the tables without their own `namespace` are, and `okm_*`. */
  readonly ns: string;
  readonly pool: DriverPool;
  readonly ownsPool: boolean;
  readonly http: ErrorStatuses | undefined;
  readonly includeValues: boolean;
  readonly logger:
    | { error?(entry: { readonly code: string; readonly summary: string }): void }
    | undefined;
  readonly connected: Promise<void>;
  readonly cache: Map<string, Plan>;
  /** `connect({ catalogDir })`. The typed raw lock sits beside `catalog.json`. */
  readonly dir: string | undefined;
  readonly generators: IdGenerators | undefined;
  /** Ceilings from `connect({ timeouts })`. */
  readonly timeouts: Timeouts | undefined;
  /** `connect({ tx: { onLostCommit: LostCommit.resolve } })`. Absent otherwise. */
  readonly txOutcome?: "resolve";
  /** Observers from `connect({ observe })`. */
  readonly hookm: readonly Hookm[] | undefined;
  /**
   * Write-observer slot from `connect({ onWrite })`.
   *
   * Shared by reference across `held()` session copies. Controller loads lazily.
   */
  readonly o?: import("./observe-emit.js").ObservingSlot;
  /**
   * Warning slot from `connect({ warnings })`.
   *
   * `undefined` when the caller did not pass one. The property stays present so
   * the assignment does not need a spread.
   */
  readonly w:
    | ((schema: QuerySchema, call: ReadCall, stack?: string, done?: ReadDone) => void)
    | undefined;
  /**
   * Default limits from `connect({ limits })`.
   *
   * `undefined` when the caller did not pass any. Checked lazily when `connected` settles.
   */
  readonly l: Limits | undefined;
  /**
   * Query observer from `connect({ onQuery })`.
   *
   * `undefined` when the caller did not pass one. Present so the assignment
   * does not need a spread.
   */
  readonly q: QueryCarrier | undefined;
  /** The value from `named()`, when a Bun.sql pool runs named statements. Absent otherwise. */
  readonly n?: NamedFeature;
  /** Set on the client a transaction hands out. `extras` are the methods only that client has. */
  readonly tx?: { readonly extras: object; readonly depth: number };
  /** Tenant value or an unscoped reason. Absent on the root client. */
  readonly scope?: CallScope;
  /** From `db.use(guarded(fn))`. Asked before a call builds a statement. Absent on a client nobody guarded. */
  readonly guard?: GuardState;
  /** Schema hooks, then the `connect({ session })` hook. */
  readonly hooks: readonly SchemaHook[] | undefined;
  /** `db.with()` values as setting name and wire text, sorted by name. Absent on the root client. */
  readonly settings?: readonly (readonly [string, string])[];
  /** SQL role for `SET LOCAL ROLE` on each unit. Absent when the session declares none. */
  readonly role?: string;
  /** From `hatches.trusted`. Throws OKM1703 for settings that may not use `trusted()`. Absent when the session does not restrict it. */
  readonly vetTrusted?: (settings: Session["settings"], call?: string) => void;
  /** Set on a client opened with `connect({ readOnly })`. */
  readonly readOnly?: import("./session/read-only.js").ReadOnly;
  /** From `connect({ writeSql: true })`. */
  readonly writeSql?: true;
  /** Set by `rlsTenancy` on a client opened with `readOnly` or `writeSql`. */
  verifyRole?: () => Promise<void>;
  /** Signs the context of each unit. Absent unless the session is `signed`. */
  readonly signer?: import("./session/signed.js").Signer;
  /**
   * Direct URL for the `watch` listen socket.
   *
   * Absent when the caller passed a pool and no `listen`. `watch` polls then.
   * This is the URL the caller wrote. The socket opens {@link listenTls} when set.
   */
  readonly listenUrl?: string;
  /** The caller passed `listen`. `watch` then opens it as written and derives nothing. */
  readonly listenGiven?: true;
  /**
   * TLS for the listen socket.
   *
   * `url` is the URL the driver opens, with TLS parameters removed. `ssl` is the
   * driver's native value. Absent when the listen socket uses the driver's default.
   */
  readonly listenTls?: {
    readonly url: string;
    readonly ssl?: unknown;
    readonly channelBinding?: "disable" | "prefer" | "require";
  };
  /**
   * URL the pool was opened with, when `connect` received a string.
   *
   * `listenUrl` can name a different socket. The feed uses this URL to see
   * whether handler transactions run on a pooler.
   */
  readonly targetUrl?: string;
  /**
   * Shared close. `for()` and `unscoped()` reuse the same promise.
   *
   * `early` is set when `close()` runs before `connected` settles (QA-M5).
   */
  readonly closing: {
    current: Promise<void> | undefined;
    early: boolean;
    /** When a stopping watch stops waiting for its handler, on `performance.now()`. */
    deadline?: number;
    /** True until the startup check settles. */
    unchecked?: boolean;
    /**
     * Stops of the listeners `watch()` and `listen()` opened. `close()` runs them first, so a
     * listener ends with the client. Absent until the first one.
     */
    held?: Set<() => Promise<void>>;
  };
};

/** Per-call modifiers of a read. */
export type Mods = {
  readonly all?: string;
  readonly required?: boolean;
  /** Presets chained on the handle. The presets module resolves them on first use. */
  readonly uses?: PresetUse | undefined;
  /**
   * Stack taken at the call site before a lazy chunk loads. `readHandle` uses
   * it for warnings so distinct, distinctOn, and other lazy reads keep their
   * own location instead of collapsing after the import.
   */
  readonly at?: Error | undefined;
};

const SINGLE_ENDPOINT: RoutingDecision = {
  endpoint: "primary",
  role: "primary",
  reason: "single-endpoint",
};

/**
 * Builds a client for one pool.
 *
 * @param schema - Caller schema
 * @param pool - Endpoint pool
 * @param options - Errors, logger, and whether `close` ends the pool
 * @returns The typed client
 */
export function createClient<
  S extends QuerySchema,
  C extends
    | {
        readonly hook: SchemaHook;
        readonly role?: string;
        readonly vetTrusted?: Session["vetTrusted"];
        readonly openReadOnly?: (
          value: unknown,
          model: QuerySchema["model"],
        ) => NonNullable<Session["readOnly"]>;
        readonly openWriteSql?: (value: unknown, readOnly: boolean) => true;
      }
    | undefined = undefined,
>(
  given: S,
  pool: DriverPool,
  options: {
    readonly endpoint?: string;
    readonly ownsPool?: boolean;
    readonly http?: ErrorStatuses | undefined;
    readonly includeValues?: boolean | undefined;
    readonly errors?: {
      readonly http?: ErrorStatuses | undefined;
      readonly includeValues?: boolean | undefined;
    };
    readonly logger?: Session["logger"] | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly timeout?: Duration | undefined;
    readonly idleTimeout?: Duration | undefined;
    readonly timeouts?: TimeoutInput | undefined;
    readonly tx?: { readonly onLostCommit?: import("./tx-outcome.js").LostCommitMode } | undefined;
    readonly observe?: readonly Hookm[] | undefined;
    readonly onWrite?: (import("./observe-types.js").OnWrite & EmitCarrier) | undefined;
    readonly warnings?:
      | ((schema: QuerySchema, call: ReadCall, stack?: string, done?: ReadDone) => void)
      | undefined;
    readonly onQuery?: QueryCarrier | undefined;
    readonly limits?: Limits | undefined;
    readonly catalog?: CatalogArtifact | undefined;
    readonly catalogDir?: string | undefined;
    readonly requireMeta?: boolean | undefined;
    readonly generators?: IdGenerators | undefined;
    readonly session?:
      | (C & { readonly signer?: () => import("./session/signed.js").Signer })
      | undefined;
    readonly listenUrl?: string | undefined;
    readonly listenTls?: Session["listenTls"] | undefined;
    readonly targetUrl?: string | undefined;
    readonly readOnly?: boolean | { readonly role: string } | undefined;
    readonly writeSql?: boolean | undefined;
  },
  ownsPool?: boolean,
): Connected<S, C> {
  const http = options.http ?? options.errors?.http;
  const namespace = clientNamespace(
    options.catalogDir,
    (options as { searchPath?: unknown }).searchPath ??
      (pool as { [key: symbol]: unknown })[Symbol.for("okmodel.poolSearchPath")],
  );
  const recorded = recordedNamespace(options.catalogDir);
  const schema = placeSchema(given, namespace, options.catalogDir);
  const includeValues = (options.includeValues ?? options.errors?.includeValues) === true;
  const owned = ownsPool ?? options.ownsPool === true;
  const txOutcome = connectOutcome(options.tx, pool);
  const bounds = poolConfig(options);
  const closing: Session["closing"] = { current: undefined, early: false };
  // `schema({ session })` is the default, so a signed schema is never read without its context.
  const installed = (options.session ?? schemaSession(schema)) as typeof options.session;
  const readOnly = readOnlyOf(options.readOnly, installed, schema);
  const checked = checkServer(
    pool,
    schema,
    http,
    options.requireMeta === true,
    callOptions(options),
    options,
    options.onWrite,
    (table) => tableApi(session, table, undefined, undefined, true),
    recorded,
  );
  // QA-M5: `connected` always has a handler. A caller that closes before awaiting
  // it must not leave a rejection unhandled. A caller who awaits it later gets
  // OKM1805, the error a call after close() gets, instead of the pool's. The
  // module loads only on this path.
  const connected = checked.catch(async (error: unknown) => {
    if (!closing.early) throw error;
    const { closedClient } = await (closedClientModule ??= import("../contracts/closed-client.js"));
    throw closedClient({
      fix: "Await client.connected before calling close().",
      cause: error,
      http,
    });
  });
  closing.unchecked = true;
  const settled = (): void => {
    closing.unchecked = false;
  };
  connected.then(settled, settled);
  const session: Session = {
    cid: clientSeq++,
    schema,
    ns: namespace,
    pool: readOnly === undefined ? pool : readOnly.pool(pool),
    ownsPool: owned,
    http,
    includeValues,
    logger: options.logger,
    connected,
    cache: new Map(),
    dir: options.catalogDir,
    generators: options.generators,
    timeouts: bounds.timeouts,
    ...(txOutcome !== undefined ? { txOutcome } : {}),
    hookm: options.observe,
    ...(options.onWrite !== undefined ? { o: { w: options.onWrite, c: undefined } } : {}),
    w: options.warnings,
    l: options.limits,
    q: options.onQuery,
    hooks: installed === undefined ? schema.hooks : [...(schema.hooks ?? []), installed.hook],
    ...(installed?.role !== undefined ? { role: installed.role } : {}),
    ...(installed?.vetTrusted !== undefined ? { vetTrusted: installed.vetTrusted } : {}),
    ...(readOnly === undefined ? {} : readOnlyFields(readOnly)),
    ...(options.writeSql === undefined || options.writeSql === false
      ? {}
      : {
          writeSql: (installed?.openWriteSql ?? needsSession("writeSql"))(
            options.writeSql,
            readOnly !== undefined,
          ),
        }),
    ...signerOf(installed),
    ...namedOf(pool),
    ...(options.listenUrl !== undefined ? { listenUrl: options.listenUrl } : {}),
    ...((options as { listen?: unknown }).listen !== undefined ? { listenGiven: true } : {}),
    ...(options.listenTls !== undefined ? { listenTls: options.listenTls } : {}),
    ...(options.targetUrl !== undefined ? { targetUrl: options.targetUrl } : {}),
    closing,
  };
  return openClient(session, true) as unknown as Connected<S, C>;
}

/** The session the schema was built with, when it is one `connect` can install. */
function schemaSession(schema: QuerySchema): SessionContext | undefined {
  const session = (schema as { readonly session?: { readonly hook?: unknown } }).session;
  return typeof session?.hook === "function" ? (session as SessionContext) : undefined;
}

/** The read-only state `connect({ readOnly })` asked for. The session module builds it. */
function readOnlyOf(
  value: unknown,
  session:
    | {
        readonly openReadOnly?: (
          value: unknown,
          model: QuerySchema["model"],
        ) => NonNullable<Session["readOnly"]>;
      }
    | undefined,
  schema: QuerySchema,
): Session["readOnly"] {
  if (value === undefined || value === false) return undefined;
  return (session?.openReadOnly ?? needsSession("readOnly"))(value, schema.model);
}

/** OKM1120 for a connect option whose code the session module carries. */
function needsSession(option: string): never {
  throw new OkmError("OKM1120", `connect({ ${option} }) needs a session.`, {
    fix: { summary: 'Pass session: sessionSettings({}) from "okmodel/session".' },
  });
}

/** What a read-only client's session holds. Its role replaces the session's. */
function readOnlyFields(readOnly: NonNullable<Session["readOnly"]>): Partial<Session> {
  return {
    readOnly,
    ...(readOnly.role === undefined ? {} : { role: readOnly.role }),
    vetTrusted: () => {
      throw readOnly.refused("trusted");
    },
  };
}

/**
 * What the pool's named statements did, from the counters its adapter keeps on `okm.statements`.
 * A pool that names nothing reports mode `unnamed` and zeros.
 */
function statementsOf(pool: DriverPool): Promise<unknown> {
  const found = (
    bare(pool) as unknown as Record<symbol, { report?: () => Promise<unknown> } | undefined>
  )[Symbol.for("okm.statements")];
  return (
    found?.report?.() ??
    Promise.resolve({
      mode: "unnamed",
      breaker: "closed",
      routed: { named: 0, unnamed: 0, fallback: 0 },
      unnamedBecause: {},
    })
  );
}

/** The `named()` value a Bun.sql pool was opened with, as a session member. */
function namedOf(pool: DriverPool): { readonly n?: NamedFeature } {
  const found = (pool as unknown as Record<symbol, { readonly feature: NamedFeature } | undefined>)[
    Symbol.for("okm.statements")
  ];
  return found?.feature === undefined ? {} : { n: found.feature };
}

/**
 * The pool under every scope wrapper, so a new scope wraps it once.
 *
 * A nested scope's pool (see {@link gated}) ends the walk, so a client derived from that scope stays
 * under the scope's gate.
 */
export function bare(pool: DriverPool): DriverPool {
  const key = Symbol.for("okmodel.pool.inner");
  const gate = Symbol.for("okmodel.pool.gate");
  for (let next: unknown = pool; next !== undefined;) {
    pool = next as DriverPool;
    if (gate in pool) break;
    next = (pool as unknown as Record<symbol, unknown>)[key];
  }
  return pool;
}

/**
 * Marks `pool` as the one a nested `tx()` hands out over `under`: scope wrappers reserve from it,
 * and {@link bare} stops at it.
 */
export function gated(pool: DriverPool, under: DriverPool): DriverPool {
  Object.defineProperty(pool, Symbol.for("okmodel.pool.inner"), { value: under });
  Object.defineProperty(pool, Symbol.for("okmodel.pool.gate"), { value: true });
  return pool;
}

/** The signer of a signed session. The keys are checked here, so a bad key fails `connect()`. */
function signerOf(
  session: { readonly signer?: () => import("./session/signed.js").Signer } | undefined,
): { readonly signer?: import("./session/signed.js").Signer } {
  return session?.signer === undefined ? {} : { signer: session.signer() };
}

/**
 * A client for a scope or a settings change on the same pool.
 *
 * It never owns the pool: closing or disposing it leaves the parent open.
 */
function derived(session: Session, change: Partial<Session>): Connected<QuerySchema> {
  return openClient({ ...session, ...change, pool: bare(session.pool), ownsPool: false });
}

/**
 * What every client of one schema shares. A shared accessor reads the client it is on from
 * {@link SLOT}, so deriving a client creates no function per table.
 */
type Layout = {
  readonly names: readonly string[];
  /** The tables a scoped client shows, and every client of a schema with no tenancy. */
  readonly all: Shown;
  /** The tables a client with no scope shows, under tenancy. Built by the first such client. */
  unscoped?: Shown;
};

/** The accessor of each table a client shows, in model order. */
type Shown = ReadonlyMap<string, PropertyDescriptor>;

/** The real client, and its handles, for an accessor that runs with a proxy as `this`. */
type Slot = {
  readonly self: object;
  readonly handle: (name: string) => TableApi<QuerySchema, string>;
};

const SLOT: unique symbol = /* @__PURE__ */ Symbol("okm.slot");

type Slotted = { readonly [SLOT]: Slot };

const layouts = /* @__PURE__ */ new WeakMap<QuerySchema, Layout>();

function layoutOf(schema: QuerySchema): Layout {
  let layout = layouts.get(schema);
  if (layout === undefined) {
    const names = Object.keys(schema.model);
    layout = { names, all: new Map(names.map((name) => [name, accessor(name)])) };
    layouts.set(schema, layout);
  }
  return layout;
}

/** The tables this client shows. Tenancy says which ones need a scope. */
function shownTo(session: Session, layout: Layout): Shown {
  const tenancy = session.schema.tenancy;
  if (tenancy === undefined || session.scope !== undefined) return layout.all;
  if (layout.unscoped === undefined) {
    const { names } = tenancy.client({ names: layout.names, scoped: false, open: () => undefined });
    const open = new Set(names);
    layout.unscoped = new Map([...layout.all].filter(([name]) => open.has(name)));
  }
  return layout.unscoped;
}

/**
 * The property of one table: it builds the handle on first read.
 *
 * The first read, or a write, turns it into a plain data property on the client, so every later read
 * is a lookup. The property stays enumerable and configurable, so `delete`, `Object.keys`, `in` and a
 * spread see it as they saw the handle itself.
 *
 * @param name - The table name
 * @returns The descriptor every client of the schema defines
 */
function accessor(name: string): PropertyDescriptor {
  const settle = (target: object, value: unknown): void => {
    Object.defineProperty(target, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  };
  return {
    get(this: Slotted) {
      const { self, handle } = this[SLOT];
      const value = handle(name);
      settle(self, value);
      return value;
    },
    set(this: Slotted, value: unknown) {
      settle(this[SLOT].self, value);
    },
    enumerable: true,
    configurable: true,
  };
}

/**
 * Builds the client for a session.
 *
 * @param session - The session
 * @param root - `true` for the client `connect` returns. Only it closes: a scoped or transaction client is a copy, and its `close()` does nothing
 * @returns The client
 */
export function openClient<S extends QuerySchema>(session: Session, root?: boolean): Connected<S> {
  const layout = layoutOf(session.schema);
  const { names } = layout;
  const shown = shownTo(session, layout);
  // A handle is built when its table is first read, then kept for this client's life.
  const handles = new Map<string, TableApi<QuerySchema, string>>();
  const make = (name: string): TableApi<QuerySchema, string> => {
    let handle = handles.get(name);
    if (handle === undefined) {
      handle = tableApi(session, name);
      handles.set(name, handle);
    }
    return handle;
  };
  /** Names a hook took off this client. */
  let hidden: Set<string> | undefined;
  const client: Record<string, unknown> = {};
  // Configurable, so a topology proxy may answer for it.
  Object.defineProperty(client, SLOT, {
    value: { self: client, handle: make } satisfies Slot,
    configurable: true,
  });
  for (const [name, property] of shown) Object.defineProperty(client, name, property);
  const close = (): Promise<void> => {
    if (!root) return Promise.resolve();
    session.closing.early = true;
    // A pool the caller passed in is theirs to close. The listeners are this client's.
    session.closing.current ??= closeClient(session);
    return session.closing.current;
  };
  Object.assign(client, {
    table(name: string) {
      if (shown.has(name) && hidden?.has(name) !== true) return make(name);
      try {
        if (
          Object.hasOwn(session.schema.model, name) &&
          session.schema.tenancy !== undefined &&
          session.scope === undefined
        ) {
          session.schema.tenancy.missing(name);
        }
        throwNamed(
          "OKM1120",
          name,
          names,
          `Table ${name} is not in the schema. Accepted names: ${names.join(", ")}.`,
        );
      } catch (error) {
        if (error instanceof OkmError) throw attachHttp(session.http, error);
        throw error;
      }
    },
    close,
    connected: session.connected,
    capabilities: session.pool.capabilities,
    statements: () => statementsOf(session.pool),
    tx: (...args: unknown[]) =>
      (transactionModule ??= import("./transaction.js")).then((mod) => mod.tx(session, args)),
    batch: (ops: unknown, options?: object) => batchHandle(session, ops, options),
    use: (feature: ClientFeature) => derived(session, feature.use(session)),
    ...session.tx?.extras,
  });
  // `listen(db, ...)` from `okmodel/pg/listen` reads the session from this slot.
  // The symbol is not a method, so an app that never imports `listen` keeps nothing.
  (client as Record<symbol, unknown>)[Symbol.for("okm.listen")] = () => session;
  (client as Record<symbol, unknown>)[Symbol.for("okm.procedure")] = (
    spec: unknown,
    args: unknown,
    options: unknown,
  ) =>
    (procedureModule ??= import("./procedure.js")).then((mod) =>
      mod.runProcedure(session, spec, args, options),
    );
  const hooks = session.hooks;
  if (hooks !== undefined) {
    for (const hook of hooks) {
      hook(client, {
        handle: (name) =>
          Object.hasOwn(session.schema.model, name) && hidden?.has(name) !== true
            ? make(name)
            : undefined,
        hide: (name) => {
          delete client[name];
          (hidden ??= new Set()).add(name);
        },
        session,
        scoped: session.scope !== undefined,
        open: (scope) => derived(session, { scope }),
        set: (merge) => derived(session, { settings: merge(session.settings) }),
      });
    }
  }
  session.guard?.wrapClient(client, session.guard, rejectedRead);
  attachAsyncDispose(client, close);
  return client as unknown as Connected<S>;
}

/**
 * Adds `[Symbol.asyncDispose]` when the runtime defines it.
 *
 * Older engines have no such symbol. Reading it there is `undefined`, so the
 * client is left unchanged.
 *
 * @param client - The connected client
 * @param close - Idempotent close for this client
 */
function attachAsyncDispose(client: object, close: () => Promise<void>): void {
  const symbol = (Symbol as { readonly asyncDispose?: symbol }).asyncDispose;
  if (typeof symbol !== "symbol") return;
  Object.defineProperty(client, symbol, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: () => close(),
  });
}

/** Marks `count({ distinct })`. The distinct chunk reads the same symbol. */
const COUNT = Symbol.for("okm.c");

/**
 * The handle of one table.
 *
 * @param session - The session
 * @param table - Table name
 * @param view - Archive visibility
 * @param uses - Presets chained so far
 * @param bare - `true` leaves the table's presets off, so the presets module reads the members the handle has without them
 * @returns The table handle
 */
export function tableApi(
  session: Session,
  table: string,
  view?: ArchiveView,
  uses?: PresetUse,
  bare?: true,
): TableApi<QuerySchema, string> {
  const base: Mods = { uses };
  const mods: WriteMods = { archive: view, uses };
  const api: Record<string, unknown> = {
    find(options: object = {}) {
      if ("lock" in options || "wait" in options) {
        return lazyRead(
          session,
          () => (lockModule ??= import("./lock.js")),
          table,
          options,
          base,
          view,
        );
      }
      if ("distinct" in options || "distinctOn" in options) {
        return lazyRead(
          session,
          () => (distinctModule ??= import("./distinct.js")),
          table,
          options,
          base,
          view,
        );
      }
      return start(session, "find", table, options, base, view);
    },
    one(options: object = {}) {
      return start(session, "one", table, options, base, view);
    },
    count(options: object = {}) {
      if ("distinct" in options || "distinctOn" in options) {
        return (api.find as (options: object) => Promise<unknown> & Record<string, unknown>)({
          ...options,
          [COUNT]: true,
        });
      }
      return start(session, "count", table, options, base, view);
    },
    exists(options: object = {}) {
      return start(session, "exists", table, options, base, view);
    },
    page(options: object) {
      return lazyRead(
        session,
        () => (pageModule ??= import("./page.js")),
        table,
        options,
        base,
        view,
      );
    },
    aggregate(options: object = {}) {
      return lazyRead(
        session,
        () => (aggregateModule ??= import("./aggregate.js")),
        table,
        options,
        base,
        view,
      );
    },
    insert(data: unknown, options: object = {}) {
      return writeHandle(session, "insert", table, data, options, mods);
    },
    update(target: unknown, options: object = {}) {
      return writeHandle(session, "update", table, target, options, mods);
    },
    delete(target: unknown, options: object = {}) {
      return writeHandle(session, "delete", table, target, options, mods);
    },
  };
  // One arrow for both walks. `sync` is the same loader with `expect` instead of `all`.
  for (const walk of ["descendants", "ancestors"]) {
    api[walk] = (id: unknown, options?: object) =>
      lazyRead(
        session,
        () => (treeModule ??= import("./tree.js")),
        table,
        { id, walk, options },
        base,
        view,
      );
  }
  api.sync = (id: unknown, relation: unknown, ids: unknown, options?: object) =>
    lazyRead(
      session,
      () => (syncModule ??= import("./sync.js")),
      table,
      { id, relation, ids, options },
      base,
      view,
      true,
    );
  const hooks = session.hooks;
  if (hooks !== undefined) {
    for (const hook of hooks) {
      hook(api, {
        table,
        ...(view !== undefined ? { view } : {}),
        uses,
        reopen: (next) =>
          tableApi(session, table, next, uses) as unknown as Record<string, unknown>,
        session,
      });
    }
  }
  // A preset records the call. The presets module runs it when the handle is used.
  const watched = session.schema.model[table]?.watch?.feature;
  if (watched !== undefined) {
    api.watch = (...args: unknown[]) =>
      watchCall(session, () => watched.start(session, table, args));
    api.until = (...args: unknown[]) =>
      Promise.resolve().then(() => watched.until(session, table, args));
  }
  for (const name in bare ? undefined : (session.schema.model[table]?.presets as object)) {
    api[name] = (...args: unknown[]) => tableApi(session, table, view, [uses, name, args]);
  }
  // `raw` and `explain` read this. The symbol is not a method, so an app that
  // never imports those functions does not keep them.
  (api as Record<symbol, unknown>)[Symbol.for("okm.lane")] = [session, table, mapError, loadRaw];
  session.readOnly?.table(api, rejectedRead);
  session.guard?.wrapTable(
    api,
    table,
    session.guard,
    session.schema.model[table]?.presets,
    rejectedRead,
  );
  return api as unknown as TableApi<QuerySchema, string>;
}

/** `batch` loads its module when it is awaited. A replica route is refused there (OKM1840). */
function batchHandle(
  session: Session,
  ops: unknown,
  options: object | undefined,
  replica?: true,
): Promise<unknown> & Record<string, unknown> {
  return queryHandle(
    () =>
      (batchModule ??= import("./batch.js")).then((mod) =>
        mod.batch(session, ops, options, replica),
      ),
    {
      replica: () => batchHandle(session, ops, options, true),
    },
    writeSite(session),
  ) as unknown as Promise<unknown> & Record<string, unknown>;
}

type WriteOp = "insert" | "update" | "delete";
type WriteMods = {
  readonly all?: string;
  readonly expect?: number;
  readonly archive?: ArchiveView | undefined;
  readonly uses?: PresetUse | undefined;
};

/** The typed `raw(db, sql, params)` chunk. `raw` calls it through the lane. */
const loadRaw = (): Promise<typeof import("./raw.js")> => (rawModule ??= import("./raw.js"));

let writers: Promise<typeof import("./write.js")> | undefined;

function loadWrite(): Promise<typeof import("./write.js")> {
  writers ??= import("./write.js");
  return writers;
}

/**
 * Runs where V8 builds the stack. Bun (JavaScriptCore) gives no user frame to a
 * thenable, so it keeps a creation capture when `warnings` is set.
 */
const V8 = (globalThis as { readonly Bun?: unknown }).Bun === undefined;

/** The `src/` or `dist/` directory this file loads from. Frames under it are OKM's. */
const OWN: readonly string[] = (() => {
  const url = typeof import.meta.url === "string" ? import.meta.url : "";
  const cut = Math.max(url.lastIndexOf("/dist/"), url.lastIndexOf("/src/"));
  if (cut === -1) return [];
  const dir = url.slice(0, cut + 5).replace(/^file:\/\/(?=\/[A-Za-z]:)?/, "");
  return [dir, dir.replaceAll("/", "\\")];
})();

/** `at async Promise.all (index 0)`: V8 names the combinator, not a line of code. */
const ENGINE = /^\s+at async Promise\.\w+ \(index \d+\)$/;

const isFrame = (line: string): boolean => /^\s+at /.test(line);

/**
 * Puts the caller's frames on an error's stack and drops OKM's own.
 *
 * Runs on the error path only. With `site` (an `Error` made where the call was
 * written) the frames come from it; without, from the error itself. The message
 * line stays. When no caller frame is left, the stack is kept as it is. A value
 * that is not an `OkmError` is left alone.
 *
 * @param error - The rejection
 * @param site - Creation capture, when the call kept one
 */
export function stampSite(error: unknown, site?: Error): void {
  if (!(error instanceof OkmError)) return;
  try {
    const stack = error.stack;
    if (typeof stack !== "string") return;
    const lines = stack.split("\n");
    const first = lines.findIndex(isFrame);
    const head = first === -1 ? lines : lines.slice(0, first);
    const frames = (site?.stack ?? stack)
      .split("\n")
      .filter(
        (line) => isFrame(line) && !ENGINE.test(line) && !OWN.some((dir) => line.includes(dir)),
      );
    // With no caller frame to show (Bun, no `warnings`), OKM's own frames stay: they are all there is.
    if (frames.length > 0) error.stack = [...head, ...frames].join("\n");
  } catch {
    // A frozen error keeps its stack.
  }
}

/**
 * V8 lists the `async` functions of an `await` chain when the stack is taken
 * after the caller's await has attached, which two awaited ticks allow. The
 * capture runs on the rejection only, so a success pays one derived promise.
 */
async function recapture(error: unknown): Promise<never> {
  if (error instanceof OkmError) {
    await Promise.resolve();
    await Promise.resolve();
    Error.captureStackTrace(error, recapture);
    stampSite(error);
  }
  throw error;
}

/** Bun, no creation capture: drop OKM's frames and rethrow. Shared, so a handle allocates nothing. */
function stampPlain(error: unknown): never {
  stampSite(error);
  throw error;
}

/** Bun fails a handle with the frames of the `site` the call kept, and without it drops OKM's. */
function stampBun(site: Error | undefined): (error: unknown) => never {
  return (error) => {
    stampSite(error, site);
    throw error;
  };
}

/**
 * Where a write or batch was called, kept only on Bun with `warnings` set.
 *
 * @param session - Client session
 * @returns An `Error` to read the frames from when the call fails
 */
function writeSite(session: Session): Error | undefined {
  return !V8 && session.w !== undefined ? new Error() : undefined;
}

/**
 * A query handle that starts its work once, the first time it is awaited.
 *
 * A failed call reports where the caller wrote it. V8 recaptures the stack at
 * the rejection. Bun reads `site`, which a call keeps only under `warnings`.
 * OKM's own frames are dropped on both.
 *
 * @param run - The work. Called at most once
 * @param extra - Methods that stay on the handle beside `then`
 * @param site - Stack of the call, where one was kept
 * @returns The handle
 */
export function queryHandle<T extends object>(
  run: () => Promise<unknown>,
  extra: T,
  site?: Error,
): Promise<unknown> & T {
  let pending: Promise<unknown> | undefined;
  const once = (): Promise<unknown> => {
    // V8 reads the caller's `async` frames only from a handler on the promise the caller awaits.
    pending ??= run().then(
      undefined,
      V8 ? recapture : site === undefined ? stampPlain : stampBun(site),
    );
    return pending;
  };
  const self = {
    // oxlint-disable-next-line unicorn/no-thenable
    then(onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) {
      return once().then(onFulfilled, onRejected);
    },
    catch(onRejected?: (error: unknown) => unknown) {
      return self.then(undefined, onRejected);
    },
    finally(fn: () => void) {
      return self.then(
        (value) => {
          fn();
          return value;
        },
        (error: unknown) => {
          fn();
          throw error;
        },
      );
    },
    ...extra,
  };
  return self as unknown as Promise<unknown> & T;
}

function writeHandle(
  session: Session,
  op: WriteOp,
  table: string,
  input: unknown,
  options: object,
  mods: WriteMods,
): Promise<unknown> & Record<string, unknown> {
  const view = (kind: "sql" | "inspect" | "describe") =>
    new Promise((resolve) => resolve(validated(session, op, table, input, options))).then((next) =>
      loadWrite().then((mod) => mod.explainHandle(session, op, table, next, options, mods, kind)),
    );
  return queryHandle(
    () => runWrite(session, op, table, input, options, mods),
    {
      // `batch` plans each operation and runs the statements of all of them as one unit.
      "~plan": () => runWrite(session, op, table, input, options, mods, true),
      "~session": session,
      sql: () => view("sql"),
      inspect: () => view("inspect"),
      describe: () => view("describe"),
      expect(count: number) {
        return writeHandle(session, op, table, input, options, { ...mods, expect: count });
      },
      all(reason: string) {
        return writeHandle(session, op, table, input, options, { ...mods, all: reason });
      },
    },
    writeSite(session),
  ) as unknown as Promise<unknown> & Record<string, unknown>;
}

/**
 * Checks the input of an insert or an update against the table's rules.
 *
 * A table validates when a field or its `validate` option holds a rule. The
 * rule is a value from `okmodel/validate`; the core calls it and never imports
 * that module. A delete, a table with no rule, and `{ validate: false }` return
 * the input as it came. The answer is a promise only when a rule's check is.
 * It runs before the connection is awaited, so a refused body never waits for
 * the pool.
 *
 * @param session - The client's session
 * @param op - Insert, update, or delete
 * @param table - Table name
 * @param input - Rows, or the update target
 * @param options - Write options
 * @returns The input with transforms applied, or a promise of it
 */
function validated(
  session: Session,
  op: WriteOp,
  table: string,
  input: unknown,
  options: object,
): unknown {
  const model = session.schema.model[table];
  if (op === "delete" || model?.validate === undefined) return input;
  if ((options as { readonly validate?: unknown }).validate === false) return input;
  return model.validate.feature.prepare(model, op, input, session.schema.tenancy);
}

async function runWrite(
  session: Session,
  op: WriteOp,
  table: string,
  input: unknown,
  options: object,
  mods: WriteMods,
  plan?: true,
): Promise<unknown> {
  const checked = validated(session, op, table, input, options);
  const rows =
    typeof (checked as { then?: unknown } | null)?.then === "function" ? await checked : checked;
  await session.connected;
  const mod = await loadWrite();
  try {
    return await mod.executeWrite(session, op, table, rows, options, mods, session.scope, plan);
  } catch (error) {
    const write = { op, returning: sendsReturning(op, options) };
    throw logged(session, await mapError(session, error, table, write));
  }
}

/**
 * Whether a write sends RETURNING. An insert does unless `returning: false`.
 * An update or delete does only when `returning` names columns or is `true`.
 */
function sendsReturning(op: WriteOp, options: object): boolean {
  const value = (options as { readonly returning?: unknown }).returning;
  return op === "insert" ? value !== false : value !== undefined && value !== false;
}

function rejectedRead(error: unknown): Promise<unknown> & Record<string, unknown> {
  const fail = (): Promise<never> => Promise.reject(error);
  return queryHandle(fail, {
    all: () => rejectedRead(error),
    required: () => rejectedRead(error),
    expect: () => rejectedRead(error),
    inspect: fail,
    sql: fail,
    describe: fail,
    // `batch` plans each operation, so a refused one reports why.
    "~plan": fail,
    stream() {
      return {
        [Symbol.asyncIterator]() {
          return { next: fail };
        },
      };
    },
  }) as unknown as Promise<unknown> & Record<string, unknown>;
}

/**
 * Runs `find` on the session the caller holds.
 *
 * Live read uses this so tenancy, policies, and limits stay on the one path.
 *
 * @param session - The client session, including scope
 * @param table - Table name
 * @param options - `find` options
 * @returns The decoded rows
 */
export function runRead(session: Session, table: string, options: object): Promise<unknown> {
  return start(session, "find", table, options, {});
}

/** A notification from the dedicated listen connection. */
export type ListenNotify = (channel: string, payload: string) => void;

/**
 * The socket `watch` heartbeats.
 *
 * `ping` resolves when the listen connection answers and rejects after
 * `timeoutMs`. A socket that cannot answer is dead, whatever it last reported.
 */
export type ListenSocket = {
  listen(channel: string): Promise<void>;
  unlisten(channel: string): Promise<void>;
  ping(timeoutMs: number): Promise<void>;
  close(): Promise<void>;
};

/** Native TLS for one listen socket. */
export type ListenTls = {
  readonly ssl?: unknown;
  readonly channelBinding?: "disable" | "prefer" | "require";
};

type OpenListen = (
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
) => Promise<ListenSocket>;

const listenDrivers = new Map<number, OpenListen>();
/** A loader until the first listen, then the load promise. A failed load puts the loader back. */
const listenSlot = new Map<number, Promise<void> | (() => Promise<OpenListen>)>();

/**
 * Registers the listen opener for a push driver.
 *
 * postgres.js registers kind `1`, node-postgres `2`, and Bun.sql `4`.
 *
 * @param kind - Driver mark
 * @param open - Opens the dedicated connection
 */
export function registerListenDriver(kind: number, open: OpenListen): void {
  listenDrivers.set(kind, open);
}

/**
 * Stores the loader for a listen opener.
 *
 * The connect entry passes a dynamic import. The import runs on the first
 * {@link openRegisteredListen} for `kind`, not when the connect module is
 * imported. The promise is cached. A load that fails rejects that call and
 * is tried again on the next one. Nothing is started here, so a failing
 * loader is not an unhandled rejection at import.
 *
 * @param kind - Driver mark
 * @param load - Loads the opener
 */
export function armListen(kind: number, load: () => Promise<OpenListen>): void {
  listenSlot.set(kind, load);
}

/**
 * Opens a listen connection the driver module registered.
 *
 * @param kind - Driver mark
 * @param url - Direct Postgres URL
 * @param onNotify - Called for each notification
 * @param onLost - Called when the socket errors or closes
 * @param tls - Native TLS for the listen socket
 * @returns The socket
 */
export async function openRegisteredListen(
  kind: number,
  url: string,
  onNotify: ListenNotify,
  onLost: (error: unknown) => void,
  tls?: ListenTls,
): Promise<ListenSocket> {
  const opened = await (listenOpenModule ??= import("./listen-open.js"));
  return opened.openArmedListen(listenDrivers, listenSlot, kind, url, onNotify, onLost, tls);
}

/**
 * Stops every watch and listener on this client and its scoped clients, then closes the pool if the client opened it.
 * See decision:the-change-feed-and-close-tell-the-truth.
 *
 * A watch handler and the statements in flight share one five second grace, counted from the
 * call: a handler still running at the end of it is no longer waited for, and the pool then
 * ends what it was waiting on.
 *
 * While the startup check has not settled the grace is one second: every call waits for the
 * check, so nothing but the client's own query is in the pool. The pool is still closed at
 * once, so it refuses the check's next statement and `connected` rejects with OKM1805
 * (decision:close-ends-what-is-still-open-after-five-seconds).
 *
 * Each stop leaves the set first, so the loop ends when the set is empty, and a
 * listener added while it waits is stopped by the next pass.
 */
async function closeClient(session: Session): Promise<void> {
  const held = session.closing.held;
  while (held?.size) {
    // A listener that never started has told its caller through `run()`. Closing is not its error to carry.
    await Promise.all([...held].map((stop) => stop().catch(() => undefined)));
  }
  if (!session.ownsPool) return;
  // What a stopped watch used of the grace is not given again. The floor lets idle sockets close.
  const { deadline, unchecked } = session.closing;
  const left = deadline === undefined ? undefined : Math.max(100, deadline - performance.now());
  // Every adapter's `close` takes a grace. A pool with none ignores it.
  await (session.pool as { close(graceMs?: number): Promise<void> }).close(
    unchecked ? 1_000 : left,
  );
}

/**
 * Wraps a subscription start in the handle a watch returns.
 *
 * `start` runs now, so a bad argument or a known mistake throws at the call.
 * A held subscription (a table watch or a channel listener) is also stopped by
 * `close()`, which waits up to five seconds for the handler that is running. A failure while the
 * subscription is running still goes to `onError`, except a known mistake,
 * which ends it.
 *
 * @param session - The client the caller used, including its scope
 * @param start - Parses the arguments and opens the subscription
 * @returns The subscription handle
 */
export function watchCall(
  session: Session,
  start: () => unknown,
): import("./types.js").WatchSubscription {
  const holding = (session.closing.held ??= new Set());
  let live: import("./types.js").WatchSubscription | undefined;
  let stopped = false;
  const stop = async (): Promise<void> => {
    holding.delete(stop);
    stopped = true;
    await live?.stop();
  };
  holding.add(stop);
  try {
    live = start() as import("./types.js").WatchSubscription;
  } catch (error) {
    holding.delete(stop);
    throw error;
  }
  if (stopped) void live.stop();
  const opened = live;
  const handle = {
    get state() {
      return opened.state ?? "poll";
    },
    get stats() {
      return opened.stats ?? { runs: 0, errors: 0, wakes: 0, queries: 0 };
    },
    run: () => opened.run(),
    stop,
  };
  attachAsyncDispose(handle, stop);
  return handle as import("./types.js").WatchSubscription;
}

function start(
  session: Session,
  op: ReadOp,
  table: string,
  options: object,
  mods: Mods,
  view?: ArchiveView,
): Promise<unknown> & Record<string, unknown> {
  const model = session.schema.model[table];
  let call: ReadCall;
  try {
    call = readCall(op, table, options, mods.all, session.scope, model, session.schema, view);
  } catch (error) {
    return rejectedRead(error instanceof OkmError ? attachHttp(session.http, error) : error);
  }
  return readHandle(
    session,
    table,
    session.l === undefined ? call : { ...call, limits: session.l },
    mods,
    async (plan, rows) => {
      const value = await decodeRows(plan, rows, table);
      if (mods.required === true && value === null) {
        throw new OkmError(
          "not_found",
          `one() on ${table} matched no row.`,
          withHttp(session.http, { kind: "not_found", table }),
        );
      }
      return value;
    },
    () => ({
      all(reason: string) {
        if (op !== "find") {
          return rejectedRead(
            new OkmError("OKM1120", `${op}() does not accept .all().`, {
              fix: {
                summary:
                  ".all(reason) is for find(). A to-many include uses { all: reason } to skip OKM1105.",
              },
            }),
          );
        }
        return start(session, op, table, options, { ...mods, all: reason }, view);
      },
      required() {
        if (op !== "one") {
          return rejectedRead(
            new OkmError("OKM1120", `${op}() does not accept .required().`, {
              fix: { summary: ".required() is for one()." },
            }),
          );
        }
        return start(session, op, table, options, { ...mods, required: true }, view);
      },
      stream(batch?: object) {
        return streamLazy(session, call, mods, view, batch);
      },
    }),
  );
}

/** What a lazy read module exports: the handle for one call. */
type LazyRead = {
  readonly build: (
    session: Session,
    table: string,
    options: object,
    mods: Mods,
    view: ArchiveView | undefined,
  ) => Promise<unknown> & Record<string, unknown>;
};

/**
 * `page`, `aggregate`, and a tree walk plan in their own chunks. `sync` uses
 * the same loader: `expect` instead of `inspect` and `all`.
 *
 * The chunk loads on the first await, `sql()`, or `inspect()`. A failed import
 * fails the call. The tenant and active-set predicates live in the planner, so
 * a call that cannot load never runs without them.
 *
 * @param sync - When true, the handle has `expect` and not `inspect` or `all`
 */
function lazyRead(
  session: Session,
  load: () => Promise<LazyRead>,
  table: string,
  options: object,
  mods: Mods,
  view: ArchiveView | undefined,
  sync?: true,
): Promise<unknown> & Record<string, unknown> {
  // Capture before the import. After await the caller frame is gone, and every
  // lazy read would share one empty location key in the warning dedupe set.
  if (session.w) mods = { ...mods, at: new Error() };
  // The handle is a thenable, so it travels inside an object to stay a handle.
  const read = () => load().then((mod) => ({ it: mod.build(session, table, options, mods, view) }));
  const sql = () => read().then((box) => (box.it.sql as () => unknown)());
  const extra: Record<string, unknown> = { sql };
  if (sync) {
    extra.expect = (count: number) =>
      lazyRead(session, load, table, options, { ...mods, expect: count } as Mods, view, true);
  } else {
    extra.inspect = () => read().then((box) => (box.it.inspect as () => unknown)());
    extra.all = (reason: string) =>
      lazyRead(session, load, table, options, { ...mods, all: reason }, view);
  }
  return queryHandle(
    () => read().then((box) => box.it),
    extra,
    mods.at,
  ) as unknown as Promise<unknown> & Record<string, unknown>;
}

/** A bound plan and its wire parameters. */
type Prepared = { readonly plan: Plan; readonly params: readonly (string | null)[] };

/** Rows as the driver returns them. */
type Rows = readonly (readonly (string | null)[])[];

/**
 * Decodes the rows of a prepared read, with includes when the plan has them.
 *
 * @param plan - Compiled plan
 * @param rows - Wire rows
 * @param table - Table name, for `not_unique`
 * @returns Rows, one row or null, a count, or a boolean
 */
export async function decodeRows(plan: Plan, rows: Rows, table: string): Promise<unknown> {
  return plan.outputs.includes.length === 0
    ? decodeResult(plan, rows, table)
    : (await (includeModule ??= import("./include.js"))).decodeIncluded(plan, rows, table);
}

/**
 * A lazy read handle for one planned call.
 *
 * `find`, `one`, `count`, and `exists` use it, and so do the lazy `page` and
 * `aggregate` modules. It plans once, caches the plan per client, maps the
 * error, and offers `inspect` and `sql`.
 *
 * @param session - Client session
 * @param table - Table name
 * @param call - The read
 * @param mods - Signal and timeout
 * @param decode - Turns the wire rows into the result
 * @param extra - Methods that belong to this read, given the memoised prepare
 * @returns The handle
 */
export function readHandle(
  session: Session,
  table: string,
  call: ReadCall,
  mods: Mods,
  decode: (plan: Plan, rows: Rows) => unknown,
  extra?: (prepare: () => Promise<Prepared>) => Record<string, unknown>,
): Promise<unknown> & Record<string, unknown> {
  let prepared: Prepared | undefined;
  const origin = call;
  // The `Error` goes to the warning slot unformatted and `callerLocation` reads `.stack` only when a
  // warning fires. The slot's declared `stack?: string` stays, so the public declaration is unchanged.
  const warnStack = mods.at ?? (session.w ? new Error() : undefined);
  const searched = "search" in call;
  const prepare = async (): Promise<Prepared> => {
    if (prepared !== undefined) return prepared;
    if (mods.uses !== undefined) {
      call = (await (presetsModule ??= import("./presets.js"))).refine(
        session.schema,
        origin,
        mods.uses,
      );
    }
    if (searched) {
      call = (await (textSearchModule ??= import("./text-search.js"))).applyTextSearch(
        session.schema,
        call,
      );
    }
    const mark = readMarks(session.schema, call);
    if ((mark & 4) !== 0) await (pathsModule ??= import("./paths.js"));
    if ((mark & 2) !== 0 && call.rel === undefined) {
      call = (await (orderRelationModule ??= import("./order-relation.js"))).attach(
        session.schema,
        call,
      );
    }
    const hooks = await hooksFor(call);
    if ((mark & 1) !== 0 || hooks?.needsOperator(session.schema, call)) {
      await loadOperatorSql();
    }
    if (call.build === undefined && lazyBuild(call)) {
      call = await (await (windowModule ??= import("./window.js"))).attach(session.schema, call);
    }
    if (call.limits !== undefined) {
      const limits = await (limitsModule ??= import("./limits.js"));
      call = limits.limit(session, call);
      if (session.w !== undefined) decode = limits.watch(session, call, warnStack, decode);
    }
    if ((mark & 4) !== 0) call = { ...call, dot: true };
    session.w?.(session.schema, call, warnStack as string | undefined);
    const bound = bindCall(session.schema, call, hooks);
    let plan = session.cache.get(bound.key);
    if (plan === undefined) {
      plan = compileCall(session.schema, call, bound.key, hooks);
      if (session.cache.size >= PLAN_LIMIT) {
        const oldest = session.cache.keys().next().value;
        if (oldest !== undefined) session.cache.delete(oldest);
      }
      session.cache.set(bound.key, plan);
    }
    prepared = { plan, params: bound.params };
    return prepared;
  };
  // True when the statement can be planned now: no include, no preset, no operator SQL,
  // and no relation order. A relation order loads its joins in `prepare`.
  const sync = (): boolean =>
    readMarks(session.schema, call) === 0 &&
    !searched &&
    call.limits === undefined &&
    call.include === undefined &&
    mods.uses === undefined &&
    !lazyBuild(call);
  const run = async (): Promise<unknown> => {
    await session.connected;
    try {
      const { plan, params } = await prepare();
      // 65,533 matches postgres.js (refuses at 65,534). Keep the literal here so
      // the param-limit chunk stays out of the featureless startup graph (B-48).
      if (params.length > 65_533) {
        (await (paramLimitModule ??= import("./param-limit.js"))).refuseParamLimit(params.length);
      }
      if (session.q !== undefined) {
        // Not awaited here: it maps and logs its own failure, and this `catch` would log it twice.
        // oxlint-disable-next-line typescript/return-await
        return (await (session.q as QueryCarrier)["~query"]()).runObservedRead(
          session,
          table,
          plan,
          params,
          call,
          decode,
        );
      }
      // A typed read is the one statement declared safe to send again (Bun.sql).
      // decision:only-a-typed-read-is-replayed-and-a-lost-call-is-unknown
      const options = { ...callOptions(call, session.timeouts?.statement), replay: true as const };
      const result = await session.pool.execute(
        plan.text,
        params as readonly WireValue[],
        session.n === undefined
          ? options
          : (session.n.readOptions(session.schema, call, plan, options) as ExecuteOptions),
      );
      if (session.hookm && result.notices.length) {
        notices(session.hookm, result.notices);
      }
      return await decode(plan, result.rows);
    } catch (error) {
      return failRead(session, table, call, error);
    }
  };
  return queryHandle(
    run,
    {
      // A query is awaitable and also has inspect and sql. It stays lazy until awaited.
      inspect(): Inspection | Promise<Inspection> {
        const source = session.schema.model[table]?.source;
        if (call.include === undefined && prepared !== undefined) {
          return finish(session, inspection(prepared.plan, prepared.params, call, source), call);
        }
        if (sync()) {
          const bound = bindNow(session, call);
          prepared = bound;
          return finish(session, inspection(bound.plan, bound.params, call, source), call);
        }
        return prepare().then(({ plan, params }) =>
          finish(session, inspection(plan, params, call, source), call),
        );
      },
      sql() {
        if (call.include === undefined && prepared !== undefined) {
          return { text: prepared.plan.text, params: prepared.params };
        }
        if (sync()) {
          const { plan, params } = bindNow(session, call);
          prepared = { plan, params };
          return { text: plan.text, params };
        }
        return prepare().then(({ plan, params }) => ({ text: plan.text, params }));
      },
      ...extra?.(prepare),
    },
    warnStack,
  ) as unknown as Promise<unknown> & Record<string, unknown>;
}

function streamLazy(
  session: Session,
  call: ReadCall,
  mods: Mods,
  view: ArchiveView | undefined,
  batch: object | undefined,
): AsyncIterable<unknown> {
  // Capture here: inside the generator the caller's frame is gone. Every batch warns at this
  // line, and on Bun a failure reads its frames from it.
  if (session.w) mods = { ...mods, at: new Error() };
  const site = V8 ? undefined : mods.at;
  return (async function* () {
    const { streamRows } = await (readStreamModule ??= import("./read-stream.js"));
    try {
      yield* streamRows(session, call, mods, view, batch, (error) => logged(session, error));
    } catch (error) {
      if (site !== undefined) stampSite(error, site);
      throw error;
    }
  })();
}

function archiveRecord(
  model: QuerySchema["model"][string] | undefined,
  view: ArchiveView | undefined,
): { readonly ruleLines: readonly AppliedRule[] } | undefined {
  if (model?.archive === undefined) return undefined;
  const rules = archiveRules(model, view);
  if (rules === undefined) return undefined;
  return { ruleLines: rules };
}

/**
 * Builds the logical read from caller options.
 *
 * @param op - Read kind
 * @param table - Table name
 * @param options - `where`, `select`, `orderBy`, `limit`, `include`
 * @param all - Reason given to `.all`
 * @param scope - Tenant scope, when the client has one
 * @param model - Table model
 * @param schema - Connected schema
 * @param view - Archive visibility
 * @returns The call the planner binds
 */
export function readCall(
  op: ReadOp,
  table: string,
  options: object,
  all: string | undefined,
  scope: CallScope | undefined,
  model: QuerySchema["model"][string] | undefined,
  schema: QuerySchema,
  view?: ArchiveView,
): ReadCall {
  const record = options as Record<string, unknown>;
  rejectKeys(record, readOptionNames(op), op, true);
  const route = record.route;
  if (route !== undefined && route !== "primary" && route !== "replica") {
    refuseValue(`${op}()`, "the option `route`", route, 'Pass "primary" or "replica".');
  }
  const call: Record<string, unknown> = {
    op,
    table,
    ...callOptions(record),
    ...archiveRecord(model, view),
  };
  for (const key of copiedReadKeys) {
    if (record[key] !== undefined) call[key] = record[key];
  }
  if ("search" in record) call.search = record.search;
  if (all !== undefined) call.all = all;
  if (scope !== undefined) call.scope = scope;
  if (schema.tenancy !== undefined && model !== undefined) {
    call.tenancyRules = schema.tenancy.rules(table, model.source, scope);
  }
  if (view !== undefined) call.archive = view;
  return call as ReadCall;
}

async function checkServer(
  pool: DriverPool,
  schema: QuerySchema,
  http: ErrorStatuses | undefined,
  requireMeta: boolean,
  options: ExecuteOptions | undefined,
  source: {
    readonly catalog?: CatalogArtifact | undefined;
    readonly catalogDir?: string | undefined;
  },
  onWrite: object | undefined,
  handleOf: (table: string) => object,
  namespace: string,
): Promise<void> {
  const { acceptServer } = await (serverCheckModule ??= import("./server-check.js"));
  await acceptServer(
    pool,
    schema,
    http,
    requireMeta,
    options,
    source,
    onWrite,
    handleOf,
    namespace,
  );
}

export async function failRead(
  session: Session,
  table: string,
  call: ReadCall,
  error: unknown,
): Promise<never> {
  const mapped = await mapError(session, error, table);
  if (session.schema.model[table]?.conceal !== true) throw logged(session, mapped);
  const { scrubCall } = await (exposureModule ??= import("./exposure.js"));
  throw logged(session, scrubCall(mapped, session.schema, call));
}

async function mapError(
  session: Session,
  error: unknown,
  target?: string,
  write?: { readonly op: WriteOp; readonly returning: boolean },
): Promise<OkmError> {
  if (error instanceof OkmError) {
    return session.http === undefined
      ? error
      : new OkmError(error.code, error.message, { ...errorFields(error), http: session.http });
  }
  const { mapPostgresError } = await (errorsModule ??= import("../dialects/pg/errors.js"));
  const refused = write === undefined ? undefined : await refusedWrite(session, error, write);
  return mapPostgresError(error, {
    ...mapOptions(session.http, session.includeValues, session.schema),
    ...(target === undefined ? {} : { target }),
    ...(refused === undefined ? {} : { write: refused }),
    ...(session.closing.current === undefined ? {} : { closed: true }),
  });
}

/**
 * A write refused with 42501 by a named policy: what it was, and the policy's command.
 *
 * Reads the catalog once per policy and pool, and only for a write that sent
 * RETURNING, the one case where the answer changes the error.
 *
 * @param session - Pool the lookup runs on
 * @param error - What the write threw
 * @param write - The operation and whether it sent RETURNING
 * @returns The write for `mapPostgresError`, or `undefined` for any other failure
 */
async function refusedWrite(
  session: Session,
  error: unknown,
  write: { readonly op: WriteOp; readonly returning: boolean },
): Promise<MapPostgresErrorOptions["write"]> {
  if (!write.returning || Reflect.get(Object(error), "sqlstate") !== "42501") return undefined;
  const { parseForbidden, policyCommand } = await (forbiddenModule ??=
    import("../dialects/pg/forbidden.js"));
  const parsed = parseForbidden(String(Reflect.get(Object(error), "message")));
  if (parsed?.policy === undefined || parsed.table === undefined) return write;
  const policyCmd = await policyCommand(session.pool, parsed.policy, parsed.table);
  return { ...write, ...(policyCmd === undefined ? {} : { policyCommand: policyCmd }) };
}

function errorFields(error: OkmError): {
  readonly kind: OkmError["kind"];
  readonly retryable: boolean;
  readonly table?: string;
  readonly columns?: readonly string[];
  readonly fix?: OkmError["fix"];
  readonly constraint?: string;
  readonly sqlstate?: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly raised?: string;
  readonly cause?: unknown;
  readonly foreign?: true;
} {
  return {
    kind: error.kind,
    retryable: error.retryable,
    ...(isForeign(error) ? { foreign: true as const, cause: error.cause } : {}),
    ...(error.table !== undefined ? { table: error.table } : {}),
    ...(error.columns.length > 0 ? { columns: error.columns } : {}),
    fix: error.fix,
    ...(error.constraint !== undefined ? { constraint: error.constraint } : {}),
    ...(error.sqlstate !== undefined ? { sqlstate: error.sqlstate } : {}),
    ...(error.detail !== undefined ? { detail: error.detail } : {}),
    ...(error.hint !== undefined ? { hint: error.hint } : {}),
    ...(error.raised !== undefined ? { raised: error.raised } : {}),
  };
}

let includeHooks: Promise<IncludeHooks> | undefined;

let operatorSql: Promise<void> | undefined;

function loadOperatorSql(): Promise<void> {
  operatorSql ??= import("./operator-sql.js").then(() => undefined);
  return operatorSql;
}

/** `computed`, or a non-string `select` entry (a window helper), writes its own statement. */
function lazyBuild({ computed, select }: ReadCall): boolean {
  return (
    computed !== undefined || (Array.isArray(select) && select.some((i) => typeof i !== "string"))
  );
}

function hooksFor(call: ReadCall): Promise<IncludeHooks | undefined> {
  if (call.include === undefined) return Promise.resolve(undefined);
  includeHooks ??= (includeModule ??= import("./include.js")).then((mod) => mod.includeHooks);
  return includeHooks;
}

function bindNow(
  session: Session,
  call: ReadCall,
): { readonly plan: Plan; readonly params: readonly (string | null)[] } {
  session.w?.(session.schema, call);
  const bound = bindCall(session.schema, call);
  const plan = compileCall(session.schema, call, bound.key);
  return { plan, params: bound.params };
}

function finish(
  session: Session,
  view: Inspection,
  call: ReadCall,
): Inspection | Promise<Inspection> {
  if (session.schema.model[call.table]?.conceal !== true) return view;
  return (exposureModule ??= import("./exposure.js")).then((mod) =>
    mod.redactView(session.schema, view, call),
  );
}

function inspection(
  plan: Plan,
  params: readonly (string | null)[],
  call: ReadCall,
  source?: string,
): Inspection {
  return {
    intent: logicalIntent(call),
    rules: appliedRules(call, source, plan.outputs.includes),
    plan: { strategy: "postgres:single-statement", statements: 1, fingerprint: plan.fingerprint },
    sql: { text: plan.text, params },
    routing: SINGLE_ENDPOINT,
  };
}

/**
 * Attaches connect's HTTP statuses to options for one {@link OkmError}.
 *
 * @param http - Statuses from `connect({ errors })`
 * @param options - Error options that do not yet name a status map
 * @returns Options `toHttp()` can read
 */
export function withHttp(
  http: ErrorStatuses | undefined,
  options: OkmErrorOptions,
): OkmErrorOptions {
  return http === undefined ? options : { ...options, http };
}

/**
 * Copies `error` so {@link OkmError.toHttp} uses the statuses from `connect`.
 *
 * @param http - Statuses from `connect({ errors })`. Omitted, `error` is returned
 * @param error - Failure that did not carry those statuses
 * @returns The error `toHttp()` reads
 */
export function attachHttp(http: ErrorStatuses | undefined, error: OkmError): OkmError {
  if (http === undefined) return error;
  return new OkmError(error.code, error.message, { ...errorFields(error), http });
}

export function callOptions(
  input: {
    readonly signal?: AbortSignal | undefined;
    readonly timeout?: Duration | undefined;
    readonly route?: "primary" | "replica" | undefined;
    readonly pin?: { name?: string } | undefined;
  },
  statement?: number,
): (ExecuteOptions & { readonly pin?: { name?: string } }) | undefined {
  const timeout = input.timeout === undefined ? statement : readTimeout(input.timeout);
  const route = input.route;
  const pin = input.pin;
  if (
    input.signal === undefined &&
    timeout === undefined &&
    route === undefined &&
    pin === undefined
  ) {
    return undefined;
  }
  return {
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(pin !== undefined ? { pin } : {}),
  };
}

/**
 * Statuses and schema the Postgres error mapper reads.
 *
 * @param http - Status overrides from `connect`
 * @param includeValues - When true, a mapped error may include bound values
 * @param schema - Schema whose names the mapper can mention
 * @returns Mapper options
 */
export function mapOptions(
  http: ErrorStatuses | undefined,
  includeValues: boolean,
  schema: QuerySchema,
): MapPostgresErrorOptions {
  return {
    ...(http !== undefined ? { http } : {}),
    ...(includeValues ? { includeValues: true } : {}),
    schema: schema as QuerySchema & MapPostgresErrorSchema,
  };
}

/**
 * Maps a driver or query error and records it on the session logger.
 *
 * The archive hook uses this so a failed statement stays an `OkmError`.
 *
 * @param session - Pool, statuses, and logger
 * @param error - Rejection from the driver or the statement chunk
 * @returns Never. The mapped error is thrown
 */
export async function settleCall(session: Session, error: unknown): Promise<never> {
  throw logged(session, await mapError(session, error));
}

function logged(session: Session, error: OkmError): OkmError {
  session.logger?.error?.({ code: error.code, summary: error.summary });
  return error;
}
