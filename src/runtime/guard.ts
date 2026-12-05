/**
 * `db.guarded(fn)`: refuses a call before the client builds a statement.
 *
 * The guard runs when a method is called, not when its handle is awaited, so a
 * refused write never reaches validation, planning, or the pool. The check
 * sits at the end of `tableApi` and on the client's own methods, so a method a
 * trait, a view, a preset, or a transaction added is checked too.
 */

import type { Call, CallGuard, CallKind } from "../contracts/calls.js";
import { fail } from "./plan.js";

/**
 * What a guard approved or refused: a handle (so `batch` can tell whose guard saw it) or an
 * error (so `batch` hands it back as it is, not mapped as a driver error).
 */
export const decided = new WeakMap<object, CallGuard>();

/**
 * Methods that read. Every other name is a write, so a guard that allows only
 * `read` stays closed for a method nobody classified. `raw` is its own kind.
 * `tests/call-kinds.test.ts` holds this list to `callKinds`.
 */
export const READS = " find one count exists page aggregate descendants ancestors watch until ";

/**
 * Joins a guard to the one already on a client. The earlier guard runs first.
 *
 * @param before - Guard on the client, if any
 * @param next - Guard passed to `guarded()`
 * @returns The guard the new client carries
 */
export function joinGuards(before: CallGuard | undefined, next: unknown): CallGuard {
  if (typeof next !== "function") {
    fail("OKM1121", "guarded() takes a function.", "Pass (call) => { ... } that throws to refuse.");
  }
  return (call: Call) => {
    before?.(call);
    const out: unknown = next(call);
    if (typeof (out as { then?: unknown } | null)?.then === "function") {
      (out as PromiseLike<unknown>).then(undefined, () => undefined);
      fail(
        "OKM1121",
        "A call guard must decide at once, not return a promise.",
        "Check before guarded().",
      );
    }
  };
}

/** The kind of a call. A locking `find` takes row locks, so it writes. */
function kindOf(method: string, first: unknown): CallKind {
  if (method === "raw") return "raw";
  const lock = (first as { readonly lock?: unknown } | null | undefined)?.lock;
  return READS.includes(` ${method} `) && (method !== "find" || lock === undefined)
    ? "read"
    : "write";
}

/** Notes that `guard` decided about `value`, when it can hold the note. */
function note<T>(guard: CallGuard, value: T): T {
  if (typeof value === "object" && value !== null) decided.set(value, guard);
  return value;
}

/**
 * Puts the named methods of `target` behind the guard.
 *
 * Each wrapper keeps the members the function carries, such as `insert.validate`.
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
  for (const name of names) {
    const fn = target[name];
    if (typeof fn !== "function") continue;
    const method = typeof name === "symbol" ? "procedure" : name;
    target[name] = Object.assign(function (this: unknown, ...args: unknown[]): unknown {
      try {
        const kind = kindOf(method, args[0]);
        guard(table === undefined ? { kind, method } : { kind, method, table });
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
  wrap(
    client,
    ["batch", "watch", "notify", "advisoryLock", Symbol.for("okm.procedure")],
    undefined,
    guard,
    refuse,
  );
}
