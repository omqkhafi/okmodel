/**
 * The pool wrapper that places `set_config` in front of a scoped unit.
 *
 * `rlsTenancy()` and `sessionSettings()` share it. One statement,
 * `select set_config(...), ...`, is the first statement of the transaction a
 * unit runs in, and `is_local` is always true. Loaded by those two imports only.
 */

import { OkmError } from "../../contracts/error.js";
import { commitAndClear, readUnit } from "../commit-clear.js";
import type { OwnWrites } from "../tx.js";
import type { Signer } from "../session/signed.js";
import type {
  DriverConnection,
  DriverPool,
  ExecuteOptions,
  ExecuteResult,
  Statement,
  WireValue,
} from "../../contracts/driver.js";

const WRAPPED = Symbol("okmodel.rls.wrapped");
/** Shared with `openClient`, which reopens a client on the pool under every wrapper. */
export const INNER = Symbol.for("okmodel.pool.inner");
/** Read by `ownPool` in `tx.ts`, which a client with no scope wrapper calls too. */
const OWN = Symbol.for("okmodel.pool.own");

/** The tenant a wrapped unit runs as: a value for `app.tenant`, or an `app.unscoped` reason. */
export type Tenant = { readonly value: string } | { readonly unscoped: string };

/** One transaction-local setting: its name and the text `set_config` receives. */
export type Setting = readonly [name: string, value: string];

type ScopeState = {
  last: string | undefined;
  pending: Promise<void> | undefined;
  epoch: number;
  /** Sets issued on this connection. A rollback to a savepoint forgets the scope only if this moved. */
  sets: number;
  /** Statements of different scopes on this connection run one at a time. */
  chain: Promise<void>;
};

type ReadUnit = (
  text: string,
  params: readonly WireValue[] | undefined,
  prelude: Statement,
  options: ExecuteOptions | undefined,
) => Promise<ExecuteResult>;

type ReadStream = (
  text: string,
  params: readonly WireValue[] | undefined,
  prelude: Statement,
  options: ExecuteOptions | undefined,
) => AsyncIterable<readonly (readonly WireValue[])[]>;

/** A pool the topology router built. */
export type RoutedPool = DriverPool & {
  readonly okmReadOnlyUnit?: ReadUnit;
  readonly okmReadOnlyStream?: ReadStream;
  okmEndpoints?: () => readonly {
    readonly name: string;
    readonly generation: number;
    readonly pool: DriverPool;
  }[];
  okmGuardInstalled?: boolean;
};

type ScopeHooks = {
  okmForgetScope?: (mark?: number) => void;
  okmScopeMark?: () => number;
  okmScopePending?: () => Promise<void> | undefined;
};

const scopeStates = new WeakMap<object, ScopeState>();

function statementOf(text: string, params: readonly WireValue[] | undefined): Statement {
  return params === undefined ? { text } : { text, params };
}

/**
 * Runs one statement inside `BEGIN READ ONLY` after the scope's `set_config`, in one round trip
 * where the driver can ({@link readUnit}).
 *
 * The caller releases the connection. A failure rolls the transaction back.
 *
 * @param conn - Reserved connection
 * @param text - User statement
 * @param params - Wire parameters
 * @param prelude - `set_config` statement
 * @param options - Deadline and cancellation, without a route hint
 * @returns The user statement's result
 */
export async function runReadOnly(
  conn: DriverConnection,
  text: string,
  params: readonly WireValue[] | undefined,
  prelude: Statement,
  options: ExecuteOptions | undefined,
): Promise<ExecuteResult> {
  try {
    const [result] = await readUnit(conn, [prelude], [statementOf(text, params)], options);
    return result!;
  } catch (error) {
    mapSetRole(prelude, error);
  }
}

/**
 * Streams one query inside `BEGIN READ ONLY` after the scope's `set_config`.
 *
 * Rows come back in chunks of 64. The caller releases the connection.
 *
 * @param conn - Reserved connection
 * @param text - User query
 * @param params - Wire parameters
 * @param prelude - `set_config` statement
 * @returns Row chunks
 */
export async function* streamHeld(
  conn: DriverConnection,
  text: string,
  params: readonly WireValue[] | undefined,
  prelude: Statement,
): AsyncGenerator<readonly (readonly WireValue[])[]> {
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
    mapSetRole(prelude, error);
  }
}

/**
 * Whether a pool is already a scope wrapper.
 *
 * @param pool - A client's pool
 * @returns True when {@link wrapPool} built it
 */
export function isWrapped(pool: object): boolean {
  return WRAPPED in pool;
}

/**
 * The pool under any scope wrappers.
 *
 * @param pool - A client's pool
 * @returns The pool a wrapper chain reserves
 */
export function innerPool(pool: DriverPool): DriverPool {
  const inner = (pool as { [INNER]?: DriverPool })[INNER];
  return inner ?? pool;
}

/** The pool a wrapper chain reserves: one chain for every scope on that connection. */
function rootPool(pool: DriverPool): DriverPool {
  let current = pool;
  for (;;) {
    const inner = (current as { [INNER]?: DriverPool })[INNER];
    if (inner === undefined) return current;
    current = inner;
  }
}

/**
 * The settings one unit runs with, `role` first.
 *
 * A signed context carries its time, so each call signs a new one.
 *
 * @param tenant - `app.tenant` or `app.unscoped`, when the unit has one
 * @param settings - Transaction-local settings, in order
 * @param role - The role the unit runs as
 * @param signer - Signs the context that replaces the tenant and every setting
 * @returns The pairs `set_config` receives
 */
export function unitSettings(
  tenant: Tenant | undefined,
  settings: readonly Setting[] | undefined,
  role?: string,
  signer?: Signer,
): readonly Setting[] {
  const pairs: Setting[] = [];
  if (role !== undefined) pairs.push(["role", role]);
  if (signer !== undefined) {
    // A unit with no tenant and no setting sends '', so a session-level SET of `okm.ctx` cannot
    // stand in for it.
    pairs.push(["okm.ctx", signer.sign(tenant, settings)]);
    return pairs;
  }
  if (tenant !== undefined) {
    pairs.push("unscoped" in tenant ? ["app.unscoped", "on"] : ["app.tenant", tenant.value]);
  }
  pairs.push(...(settings ?? []));
  return pairs;
}

/** One `set_config($n, $n+1, true)` per pair, for a statement whose parameters are the pairs in order. */
export function setCalls(pairs: readonly Setting[]): readonly string[] {
  return pairs.map((_, at) => `set_config($${2 * at + 1}, $${2 * at + 2}, true)`);
}

/**
 * The `set_config` statement for one unit.
 *
 * A tenant alone keeps its fixed text. Settings join it in one statement and
 * every name and value is a parameter.
 *
 * @param tenant - `app.tenant` or `app.unscoped`, when the unit has one
 * @param settings - Transaction-local settings, in order
 * @returns The prelude
 */
export function preludeOf(
  tenant: Tenant | undefined,
  settings: readonly Setting[] | undefined,
  role?: string,
  signer?: Signer,
): Statement {
  if (
    signer === undefined &&
    role === undefined &&
    tenant !== undefined &&
    (settings === undefined || settings.length === 0)
  ) {
    if ("unscoped" in tenant) return { text: "select set_config('app.unscoped', 'on', true)" };
    return {
      text: "select set_config('app.tenant', $1, true)",
      params: [tenant.value],
    };
  }
  const pairs = unitSettings(tenant, settings, role, signer);
  // A read-only client wraps a session that has nothing to set.
  if (pairs.length === 0) return { text: "select 1" };
  return { text: `select ${setCalls(pairs).join(", ")}`, params: pairs.flat() };
}

/**
 * The key two units share when they set the same thing.
 *
 * A unit sets again only when its key differs from the last one set on the
 * connection (D241).
 *
 * @param tenant - The unit's tenant, when it has one
 * @param settings - The unit's settings
 * @returns A string that is equal for equal scopes
 */
export function scopeKeyOf(
  tenant: Tenant | undefined,
  settings: readonly Setting[] | undefined,
  role?: string,
): string {
  const head =
    tenant === undefined ? "" : "unscoped" in tenant ? `u:${tenant.unscoped}` : tenant.value;
  const body =
    settings === undefined || settings.length === 0 ? head : `${head}\n${JSON.stringify(settings)}`;
  return role === undefined ? body : `${role}\n${body}`;
}

/**
 * Wraps a pool so every statement runs after the unit's `set_config`.
 *
 * Outside a transaction a write is `batch([prelude, statement])` and a read is
 * `BEGIN READ ONLY` on the routed endpoint. Inside a transaction the prelude
 * is queued as soon as the client exists, before any savepoint, and runs again
 * only when a statement's scope differs from the last one set.
 *
 * @param inner - The pool to wrap
 * @param tenant - The tenant part of the prelude
 * @param settings - The settings part of the prelude
 * @param inside - True on the client a transaction hands out
 * @param ensure - Runs before every statement. The RLS role check
 * @param own - On an `unscoped()` client under row-level security, what the library's own writes
 *   are checked against. It gives the pool {@link ownPool} hands to them
 * @returns The wrapped pool
 */
export function wrapPool(
  inner: DriverPool,
  tenant: Tenant | undefined,
  settings: readonly Setting[] | undefined,
  inside: boolean,
  ensure: () => Promise<void> = () => Promise.resolve(),
  role?: string,
  signer?: Signer,
  own?: (writes: readonly string[], feed: string | undefined) => void,
): DriverPool {
  // A signed context carries its time, so each unit signs its own. A plain prelude never changes.
  const fixed = signer === undefined ? preludeOf(tenant, settings, role) : undefined;
  const setting = (): Statement => fixed ?? preludeOf(tenant, settings, role, signer);
  const key = scopeKeyOf(tenant, settings, role);
  const unscoped = tenant !== undefined && "unscoped" in tenant;
  const state = inside ? scopeState(rootPool(inner)) : undefined;
  if (state !== undefined) queueScope(inner, setting, key, state);
  const arm = (): Promise<void> =>
    state === undefined ? Promise.resolve() : ensureScope(inner, setting, key, state);
  // Sends a statement after the scope's prelude. Whether it may write was decided before.
  const execute: DriverPool["execute"] = async (text, params, options) => {
    if (inside) {
      if (state === undefined) {
        await arm();
        return inner.execute(text, params, options);
      }
      const release = await acquire(state);
      try {
        await ensureScope(inner, setting, key, state);
        return await inner.execute(text, params, options);
      } finally {
        release();
      }
    }
    if (isReadSql(text)) {
      return runScopedRead(inner, text, params, setting, options, tenant === undefined);
    }
    const results = await batchScoped(inner, [setting(), statementOf(text, params)], options);
    const result = results[1];
    if (result === undefined) {
      throw new OkmError("OKM1111", "The driver returned no result for the statement.", {
        fix: {
          summary: "Use a Postgres driver that returns one result per batched statement.",
        },
      });
    }
    return result;
  };
  const batch: DriverPool["batch"] = async (statements, options) => {
    if (inside) {
      if (state === undefined) {
        await arm();
        return inner.batch(statements, options);
      }
      const release = await acquire(state);
      try {
        await ensureScope(inner, setting, key, state);
        return await inner.batch(statements, options);
      } finally {
        release();
      }
    }
    if (statements.length > 0 && statements.every((statement) => isReadSql(statement.text))) {
      const results: ExecuteResult[] = [];
      for (const statement of statements) {
        results.push(
          await runScopedRead(
            inner,
            statement.text,
            statement.params,
            setting,
            options,
            tenant === undefined,
          ),
        );
      }
      return results;
    }
    const results = await batchScoped(
      inner,
      [setting(), ...statements.map((statement) => statementOf(statement.text, statement.params))],
      options,
    );
    return results.slice(1);
  };
  const wrapped: DriverPool = {
    capabilities: inner.capabilities,
    execute: async (text, params, options) => {
      await ensure();
      if (unscoped && isWriteSql(text)) unscopedWrite();
      return execute(text, params, options);
    },
    batch: async (statements, options) => {
      await ensure();
      if (unscoped && statements.some((statement) => isWriteSql(statement.text))) unscopedWrite();
      return batch(statements, options);
    },
    stats: () => inner.stats(),
    close: (graceMs?: number) =>
      (inner as { close(graceMs?: number): Promise<void> }).close(graceMs),
  };
  if (state !== undefined) bindScopeHooks(inner, wrapped, state);
  if (inner.reserve !== undefined) wrapped.reserve = () => inner.reserve!();
  if (inner.describe !== undefined) {
    wrapped.describe = (text, params) => inner.describe!(text, params);
  }
  if (inner.listen !== undefined)
    wrapped.listen = (channel, onNotify) => inner.listen!(channel, onNotify);
  if (inner.cancel !== undefined) wrapped.cancel = () => inner.cancel!();
  if (inner.stream !== undefined || (inner as RoutedPool).okmReadOnlyStream !== undefined) {
    wrapped.stream = (text, params) =>
      streamScoped(inner, text, params, setting, key, inside, unscoped, ensure, arm, state);
  }
  Object.defineProperty(wrapped, WRAPPED, { value: true });
  Object.defineProperty(wrapped, INNER, { value: inner });
  if (own !== undefined) {
    // The same pool without the text check. Only a symbol reaches it, so no statement can.
    const passed = Object.create(wrapped, {
      execute: {
        value: (async (text, params, options) => {
          await ensure();
          return execute(text, params, options);
        }) satisfies DriverPool["execute"],
      },
      batch: {
        value: (async (statements, options) => {
          await ensure();
          return batch(statements, options);
        }) satisfies DriverPool["batch"],
      },
    }) as DriverPool;
    Object.defineProperty(wrapped, OWN, {
      value: ((writes, feed) => {
        own(writes, feed);
        return passed;
      }) satisfies OwnWrites,
    });
  }
  return wrapped;
}

async function runScopedRead(
  inner: DriverPool,
  text: string,
  params: readonly WireValue[] | undefined,
  setting: () => Statement,
  options: ExecuteOptions | undefined,
  batched: boolean,
): Promise<ExecuteResult> {
  const unit = (inner as RoutedPool).okmReadOnlyUnit;
  if (unit !== undefined) return unit(text, params, setting(), options);
  if (inner.reserve === undefined) {
    // Neon over HTTP has no connection to hold. Settings alone run the read in
    // the one transaction([...]) the prelude opens.
    if (batched) {
      const results = await batchScoped(inner, [setting(), statementOf(text, params)], options);
      const result = results[1];
      if (result !== undefined) return result;
    }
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
  const conn = await inner.reserve();
  try {
    return await runReadOnly(conn, text, params, setting(), options);
  } finally {
    await conn.release();
  }
}

function streamScoped(
  inner: DriverPool,
  text: string,
  params: readonly WireValue[] | undefined,
  setting: () => Statement,
  key: string,
  inside: boolean,
  unscoped: boolean,
  ensure: () => Promise<void>,
  arm: () => Promise<void>,
  state: ScopeState | undefined,
): AsyncIterable<readonly (readonly WireValue[])[]> {
  return (async function* () {
    await ensure();
    if (unscoped && isWriteSql(text)) unscopedWrite();
    const routed = (inner as RoutedPool).okmReadOnlyStream;
    if (!inside && isReadSql(text) && routed !== undefined) {
      yield* routed(text, params, setting(), undefined);
      return;
    }
    if (inside) {
      if (inner.stream === undefined) {
        throw new OkmError("OKM1111", "stream() inside tx() needs a driver stream.", {
          fix: {
            summary: "Stream outside the transaction, or read with find().",
          },
        });
      }
      if (state === undefined) {
        await arm();
        yield* inner.stream(text, params);
        return;
      }
      const release = await acquire(state);
      try {
        await ensureScope(inner, setting, key, state);
        yield* inner.stream(text, params);
      } finally {
        release();
      }
      return;
    }
    if (inner.reserve === undefined) {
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
    const conn = await inner.reserve();
    try {
      yield* streamHeld(conn, text, params, setting());
    } finally {
      await conn.release();
    }
  })();
}

function scopeState(pool: object): ScopeState {
  let state = scopeStates.get(pool);
  if (state === undefined) {
    state = {
      last: undefined,
      pending: undefined,
      epoch: 0,
      sets: 0,
      chain: Promise.resolve(),
    };
    scopeStates.set(pool, state);
  }
  return state;
}

/**
 * Runs `run` after every earlier statement on this connection.
 *
 * The caller holds the returned release until its own statement has finished,
 * so a second scope cannot read the first scope's `set_config`.
 */
function acquire(state: ScopeState): Promise<() => void> {
  const previous = state.chain;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.chain = previous.then(
    () => gate,
    () => gate,
  );
  return previous.then(
    () => release,
    () => release,
  );
}

async function batchScoped(
  inner: DriverPool,
  statements: readonly Statement[],
  options: ExecuteOptions | undefined,
): Promise<readonly ExecuteResult[]> {
  try {
    return await inner.batch(statements, options);
  } catch (error) {
    mapSetRole(statements[0], error);
  }
}

/**
 * Turns a refused `set_config('role', …)` into OKM1923.
 *
 * A mapped driver error keeps SQLSTATE `42501` on `sqlstate`. The read-only
 * unit calls this because that path does not go through {@link wrapPool}.
 * Any other error is rethrown.
 *
 * @param setting - The prelude that may set the role
 * @param error - The failure from that prelude or the statement after it
 */
export function mapScopeError(setting: Statement, error: unknown): never {
  mapSetRole(setting, error);
}

function mapSetRole(setting: Statement | undefined, error: unknown): never {
  const params = setting?.params;
  const role = params?.[0] === "role" && typeof params[1] === "string" ? params[1] : undefined;
  if (role !== undefined && deniedSetRole(error)) {
    throw new OkmError("OKM1923", `SET ROLE ${role} was refused.`, {
      kind: "forbidden",
      fix: {
        summary: "Grant the login role membership in that role before using it.",
      },
    });
  }
  throw error;
}

function deniedSetRole(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as {
    code?: unknown;
    sqlstate?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
  const privilege =
    record.code === "42501" || record.sqlstate === "42501" || message.includes("42501");
  if (privilege && message.includes("set role")) return true;
  return record.cause !== undefined && deniedSetRole(record.cause);
}

/**
 * Queues `set_config` as soon as the transaction client exists.
 *
 * That is after `BEGIN` and before the callback, so a later savepoint cannot
 * roll the setting back. A second scope waits until the first write finishes.
 */
function queueScope(
  inner: DriverPool,
  prelude: () => Statement,
  key: string,
  state: ScopeState,
): void {
  if (state.last === key || state.pending !== undefined) return;
  const epoch = state.epoch;
  state.sets += 1;
  const setting = prelude();
  const run = inner.execute(setting.text, setting.params).then(
    () => {
      // Every statement waits for `pending` before it sets, so nothing ran
      // between this write and here and the next statement of this scope can skip it.
      if (state.pending !== run) return;
      state.pending = undefined;
      if (state.epoch === epoch) state.last = key;
    },
    (error: unknown) => {
      mapSetRole(setting, error);
    },
  );
  state.pending = run;
  void run.catch(() => {
    if (state.pending === run) state.pending = undefined;
  });
}

/** Sets the scope when this statement's scope is not the one last applied. */
async function ensureScope(
  inner: DriverPool,
  prelude: () => Statement,
  key: string,
  state: ScopeState,
): Promise<void> {
  const pending = state.pending;
  if (pending !== undefined) await pending;
  if (state.last === key) return;
  const epoch = state.epoch;
  state.sets += 1;
  const setting = prelude();
  try {
    await inner.execute(setting.text, setting.params);
  } catch (error) {
    mapSetRole(setting, error);
  }
  if (state.epoch !== epoch) return;
  state.last = key;
}

function bindScopeHooks(inner: DriverPool, wrapped: DriverPool, state: ScopeState): void {
  const hooks: ScopeHooks = {
    okmForgetScope(mark) {
      if (mark === state.sets) return;
      state.epoch += 1;
      state.last = undefined;
      state.pending = undefined;
      state.chain = Promise.resolve();
    },
    okmScopePending() {
      return state.pending;
    },
    okmScopeMark() {
      return state.sets;
    },
  };
  Object.assign(inner, hooks);
  Object.assign(wrapped, hooks);
}

function unscopedWrite(): never {
  throw new OkmError("OKM1701", "unscoped() cannot write under row-level security.", {
    fix: {
      summary:
        "Cross-tenant writes belong to the migration role. Use for() to write as one tenant.",
    },
  });
}

function isWriteSql(text: string): boolean {
  const sql = text.trimStart().toLowerCase().replace(/\s+/g, " ");
  if (/^(insert|update|delete|refresh|truncate|create|alter|drop|grant|revoke|copy)\b/.test(sql)) {
    return true;
  }
  return sql.startsWith("with ") && /\b(insert|update|delete)\b/.test(sql);
}

function isReadSql(text: string): boolean {
  const sql = text.trimStart().toLowerCase().replace(/\s+/g, " ");
  if (/^(select|values|table|show|explain)\b/.test(sql)) {
    return !/\sfor (no key update|key share|update|share)\b/.test(sql);
  }
  return sql.startsWith("with ") && !/\b(insert|update|delete)\b/.test(sql);
}
