/**
 * `db.guarded(fn)`: refuses a call before the client builds a statement.
 *
 * The guard runs when a method is called, not when its handle is awaited, so a
 * refused write never reaches validation, planning, or the pool. The check
 * sits at the end of `tableApi` and on the client's own methods, so a method a
 * trait, a view, a preset, or a transaction added is checked too.
 */

import { callKinds, type Call, type CallGuard, type CallKind } from "../contracts/calls.js";
import { OkmError } from "../contracts/error.js";
import { installGuardKit } from "./guard-hook.js";

/** Marks a handle the guard approved or refused, for `batch` to compare with its own. */
const GUARD_MARK = "~guard" as const;

/** Errors a guard threw. `batch` hands these back as they are instead of mapping them as driver errors. */
const refusals = new WeakSet<object>();

/** Whether a guard threw this error. */
function isRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && refusals.has(error);
}

/** Whether this guard approved or refused the handle. `batch` takes only handles its own guard saw. */
function made(handle: unknown, guard: CallGuard): boolean {
  return (handle as { readonly [GUARD_MARK]?: unknown } | null)?.[GUARD_MARK] === guard;
}

/** Methods that only hand back another handle. They are not calls. */
const HANDLES = ["withArchived", "onlyArchived"];

/**
 * Joins a guard to the one already on a client. The earlier guard runs first.
 *
 * The result also refuses a guard that returns a promise: a late throw could
 * not stop the call, so the call is stopped here.
 *
 * @param before - Guard on the client, if any
 * @param next - Guard passed to `guarded()`
 * @returns The guard the new client carries
 */
function joinGuards(before: CallGuard | undefined, next: unknown): CallGuard {
  if (typeof next !== "function") {
    throw new OkmError(
      "OKM1121",
      `guarded() takes a function, and received ${next === null ? "null" : typeof next}.`,
      { fix: { summary: "Pass (call) => { ... } that throws to refuse a call." } },
    );
  }
  return (call) => {
    before?.(call);
    const out: unknown = (next as (call: Call) => unknown)(call);
    if (typeof (out as { then?: unknown } | null)?.then === "function") {
      (out as PromiseLike<unknown>).then(undefined, () => undefined);
      throw new OkmError(
        "OKM1121",
        "A call guard must decide at once, and this one returned a promise.",
        {
          fix: {
            summary: "Make the slow check before guarded(), and have the guard throw to refuse.",
          },
        },
      );
    }
  };
}

/** The kind of a call. A method `callKinds` does not name is a write, so a read-only guard stays closed. */
function kindOf(method: string, args: readonly unknown[]): CallKind {
  const kind: CallKind = (callKinds as Readonly<Record<string, CallKind>>)[method] ?? "write";
  const first = args[0] as { readonly lock?: unknown } | null | undefined;
  return method === "find" &&
    typeof first === "object" &&
    first !== null &&
    first.lock !== undefined
    ? "write"
    : kind;
}

/** Marks what a wrapped method returned, so `batch` can tell whose guard approved it. */
function mark<T>(guard: CallGuard, value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.defineProperty(value, GUARD_MARK, { value: guard });
  }
  return value;
}

/**
 * One method behind the guard.
 *
 * A proxy keeps the members the function carries, such as `insert.validate`.
 * `watch` returns a subscription, which cannot hold a refusal, so it throws at
 * once. Every other method hands back a rejected handle.
 */
function behind(
  guard: CallGuard,
  method: string,
  table: string | undefined,
  fn: (...args: unknown[]) => unknown,
  refuse: (error: unknown) => unknown,
): unknown {
  return new Proxy(fn, {
    apply(target, self, args: unknown[]) {
      const kind = kindOf(method, args);
      try {
        guard(table === undefined ? { kind, method } : { kind, method, table });
      } catch (error) {
        if (typeof error === "object" && error !== null) refusals.add(error);
        if (method === "watch") throw error;
        return mark(guard, refuse(error));
      }
      return mark(guard, Reflect.apply(target, self, args));
    },
  });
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
export function guardTable(
  api: Record<string, unknown>,
  table: string,
  guard: CallGuard,
  presets: object | undefined,
  refuse: (error: unknown) => unknown,
): void {
  for (const name of Object.keys(api)) {
    const fn = api[name];
    if (
      typeof fn !== "function" ||
      HANDLES.includes(name) ||
      (presets !== undefined && name in presets)
    ) {
      continue;
    }
    api[name] = behind(guard, name, table, fn as (...args: unknown[]) => unknown, refuse);
  }
}

/**
 * Puts the client's own methods behind the guard.
 *
 * `tx`, `table`, `for`, `unscoped`, `with`, and `guarded` are left alone: the
 * handles and clients they hand back carry the guard.
 *
 * @param client - The finished client
 * @param guard - The client's guard
 * @param refuse - Builds the rejected handle for an error
 */
export function guardClient(
  client: Record<string | symbol, unknown>,
  guard: CallGuard,
  refuse: (error: unknown) => unknown,
): void {
  for (const name of ["batch", "watch", "notify", "advisoryLock"]) {
    const fn = client[name];
    if (typeof fn === "function") {
      client[name] = behind(guard, name, undefined, fn as (...args: unknown[]) => unknown, refuse);
    }
  }
  const slot = Symbol.for("okm.procedure");
  const run = client[slot];
  if (typeof run === "function") {
    client[slot] = behind(
      guard,
      "procedure",
      undefined,
      run as (...args: unknown[]) => unknown,
      refuse,
    );
  }
}

/** Installs the guard code in the slot the client calls. `okmodel/calls` runs this. */
export function armGuards(): void {
  installGuardKit({
    join: joinGuards,
    client: guardClient,
    table: guardTable,
    made,
    refused: isRefusal,
  });
}
