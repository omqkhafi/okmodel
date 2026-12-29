/**
 * `guarded(fn)` from `okmodel/calls`: refuses a call before the client builds a statement.
 *
 * `db.use(guarded(fn))` derives a client that calls `fn` when a method is called, not
 * when its handle is awaited, so a refused write never reaches validation,
 * planning, or the pool. The check sits at the end of `tableApi` and on the
 * client's own methods, so a method a trait, a view, a preset, or a transaction
 * added is checked too. The call carries `scope` when the client has a tenant,
 * an unscoped reason, or, for typed raw and `writeSql()`, a trusted reason. The core never
 * imports this module: the value `guarded()` returns carries it, so an app
 * that does not call `guarded()` loads none of it.
 */

import type { Call, CallGuard, CallKind } from "./calls.js";
import { withScope } from "./call-scope.js";
import { OkmError } from "./error.js";
import type { ClientFeature } from "./feature.js";

/** Throws OKM1121. */
function refused(message: string, fix: string): never {
  throw new OkmError("OKM1121", message, { fix: { summary: fix } });
}

/**
 * What a guard approved or refused: a handle (so `batch` can tell whose guard saw it) or an
 * error (so `batch` hands it back as it is, not mapped as a driver error).
 */
const decided = new WeakMap<object, CallGuard>();

/** The client slot `listen(db, ...)` from `okmodel/pg/listen` reads. */
const LISTEN = Symbol.for("okm.listen");
const LANE = Symbol.for("okm.lane");

/**
 * Methods that read. Every other name is a write, so a guard that allows only
 * `read` stays closed for a method nobody classified. `raw` is its own kind.
 * `tests/call-kinds.test.ts` holds this list to `callKinds`.
 */
export const READS = " find one count exists page aggregate descendants ancestors watch until ";

/**
 * What a client carries after `db.use(guarded(fn))`.
 *
 * The call itself is the guard. The members are the wrapping the core runs at the
 * end of `tableApi` and on the client's own methods, and the map `batch` reads.
 */
export type GuardState = CallGuard & {
  /** Puts a table handle's methods behind the guard. */
  readonly wrapTable: typeof guardTable;
  /** Puts the client's own methods behind the guard. */
  readonly wrapClient: typeof guardClient;
  /** What this guard approved or refused. */
  readonly decided: WeakMap<object, CallGuard>;
};

/**
 * Refuses a call before a statement is built.
 *
 * Pass the value to `db.use`. The earlier guard on that client runs first.
 *
 * @param guard - Called with each call, including its scope. Throw to refuse it. It must decide at once
 * @returns The value for `db.use`
 */
export function guarded(guard: CallGuard): ClientFeature {
  if (typeof guard !== "function") {
    refused("guarded() takes a function.", "Pass (call) => { ... } that throws to refuse.");
  }
  return {
    "~feature": "guard",
    use(session) {
      const before = (session as { readonly guard?: CallGuard }).guard;
      const joined = Object.assign(
        (call: Call): void => {
          before?.(call);
          const out: unknown = guard(call);
          if (typeof (out as { then?: unknown } | null)?.then === "function") {
            (out as PromiseLike<unknown>).then(undefined, () => undefined);
            refused(
              "A call guard must decide at once, not return a promise.",
              "Check before guarded().",
            );
          }
        },
        { wrapTable: guardTable, wrapClient: guardClient, decided },
      );
      return { guard: joined as GuardState };
    },
  };
}

/** The kind of a call. A locking `find` takes row locks, so it writes. */
function kindOf(method: string, first: unknown): CallKind {
  if (method === "raw" || method === "readSql" || method === "writeSql") return "raw";
  const lock = (first as { readonly lock?: unknown } | null | undefined)?.lock;
  return READS.includes(` ${method} `) && (method !== "find" || lock === undefined)
    ? "read"
    : "write";
}

/** The `reason` option, trimmed as `trusted()` trims it. The call refuses one that is missing. */
function reasonOf(options: unknown): string | undefined {
  const reason = (options as { readonly reason?: unknown } | null | undefined)?.reason;
  return typeof reason === "string" ? reason.trim() : undefined;
}

/** Notes that `guard` decided about `value`, when it can hold the note. */
function note<T>(guard: CallGuard, value: T): T {
  if (typeof value === "object" && value !== null) decided.set(value, guard);
  return value;
}

/**
 * Gives `wrapper` every own member of `fn`, with its descriptor.
 *
 * `Object.assign` copies enumerable members and reads a getter once, so a refusal the handle
 * installed as a non-enumerable getter (the removed `insert.check` of 0.11) would be gone, or
 * would throw while the wrapper was built. A descriptor copy keeps it and keeps it unlisted.
 *
 * @param wrapper - The function that runs the guard
 * @param fn - The method it wraps
 * @returns `wrapper`
 */
function carry<T extends (...args: never[]) => unknown>(wrapper: T, fn: unknown): T {
  for (const key of Reflect.ownKeys(fn as object)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    Object.defineProperty(wrapper, key, Object.getOwnPropertyDescriptor(fn as object, key) ?? {});
  }
  return wrapper;
}

/**
 * Puts the named methods of `target` behind the guard.
 *
 * Each wrapper keeps the members the function carries, those that are not enumerable too.
 * `watch` returns a subscription, which cannot hold a refusal, so it throws at
 * once. Every other method hands back a rejected handle.
 */
function wrap(
  target: Record<string | symbol, unknown>,
  names: readonly (string | symbol)[],
  table: string | undefined,
  guard: CallGuard,
  refuse: (error: unknown) => unknown,
): void {
  // The lane and the listen slot already hold this client's session. Read it
  // when the guard runs. A client derived after `guarded()` then shows its own
  // scope. Passing the session through `wrapTable` would sit on the featureless
  // graph (`decision:a-guarded-call-carries-its-scope`).
  const read = sessionOf(target);
  for (const name of names) {
    const fn = target[name];
    if (typeof fn !== "function") continue;
    // `listen(db, ...)` is a watch of a channel: it reads, and it throws at once.
    const method = name === LISTEN ? "watch" : typeof name === "symbol" ? "procedure" : name;
    target[name] = carry(function (this: unknown, ...args: unknown[]): unknown {
      try {
        const kind = kindOf(method, args[0]);
        const call = table === undefined ? { kind, method } : { kind, method, table };
        // `trusted()` cannot wrap a client method, so `writeSql()` takes its reason as an option.
        guard(withScope(call, read(), method === "writeSql" ? reasonOf(args[1]) : undefined));
      } catch (error) {
        note(guard, error);
        if (method === "watch") throw error;
        return note(guard, refuse(error));
      }
      return note(guard, (fn as (...a: unknown[]) => unknown).apply(this, args));
    }, fn);
  }
}

/**
 * Reads the session the wrap target already holds.
 *
 * A table handle stores it on the lane. A client stores it behind the listen
 * slot, which this reads before that slot is wrapped.
 *
 * @param target - The table handle or the client about to be wrapped
 * @returns A function that returns that session when the guard runs
 */
function sessionOf(target: Record<string | symbol, unknown>): () => object | undefined {
  const lane = target[LANE];
  if (Array.isArray(lane)) {
    const session: unknown = lane[0];
    return () => (isObject(session) ? session : undefined);
  }
  const listen = target[LISTEN];
  if (typeof listen === "function") {
    return () => {
      const session: unknown = listen();
      return isObject(session) ? session : undefined;
    };
  }
  return () => undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

/**
 * Puts a table handle's methods behind the guard.
 *
 * @param api - The finished handle, after hooks, presets, and `watch`
 * @param table - Table name
 * @param guard - The client's guard
 * @param presets - Preset names on this table. They hand back handles
 * @param refuse - Builds the rejected handle for an error
 */
function guardTable(
  api: Record<string, unknown>,
  table: string,
  guard: CallGuard,
  presets: object | undefined,
  refuse: (error: unknown) => unknown,
): void {
  wrap(
    api,
    Object.keys(api).filter(
      (name) =>
        name !== "withArchived" &&
        name !== "onlyArchived" &&
        !(presets !== undefined && name in presets),
    ),
    table,
    guard,
    refuse,
  );
}

/**
 * Puts the client's own methods behind the guard.
 *
 * `tx`, `table`, `for`, `unscoped`, `with`, and `use` are left alone: the
 * handles and clients they hand back carry the guard.
 *
 * @param client - The finished client
 * @param guard - The client's guard
 * @param refuse - Builds the rejected handle for an error
 */
function guardClient(
  client: Record<string | symbol, unknown>,
  guard: CallGuard,
  refuse: (error: unknown) => unknown,
): void {
  wrap(
    client,
    ["batch", "notify", "advisoryLock", "readSql", "writeSql", Symbol.for("okm.procedure"), LISTEN],
    undefined,
    guard,
    refuse,
  );
}
