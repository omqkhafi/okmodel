/**
 * The record a typed function call carries.
 *
 * `fn()` returns a `sql` fragment for a call, and a fragment keeps text and parameters, not the
 * function it names. A policy has to store that function, as a trigger does, so the call carries
 * a record under a `WeakMap` key. The index printer reads it from here and does not import
 * `fn()`, so a schema without a function loads nothing.
 */

/** One argument of a call, as the printer needs it. */
export type CallArg =
  | { readonly k: "null" }
  | { readonly k: "lit"; readonly v: string | number | boolean }
  | { readonly k: "col"; readonly n: string }
  | { readonly k: "call"; readonly mark: CallMark }
  /** An `okmodel/expr` value, such as a session setting handle. */
  | { readonly k: "expr"; readonly e: unknown }
  /** A `sql` fragment the printer cannot place outside a query. */
  | { readonly k: "sql" };

/** The function a typed call names, and its arguments. */
export type CallMark = {
  readonly schema: string;
  readonly name: string;
  readonly argTypes: readonly string[];
  readonly args: readonly CallArg[];
};

/**
 * The keys are global symbols, like the mark on `sql` text and on an expression. The schema file
 * and the CLI that reads it can load two copies of this module, and a `WeakMap` in one copy would
 * not see what the other wrote.
 */
const CALL = Symbol.for("okmodel.fn.call");
const NAMED = Symbol.for("okmodel.fn.namespace");

function put(target: object, key: symbol, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: false, configurable: true });
}

/**
 * Records the function a call names.
 *
 * @param call - The value `fn()` returned for the call
 * @param mark - Function and arguments
 * @returns `call`
 */
export function markCall<T extends object>(call: T, mark: CallMark): T {
  put(call, CALL, mark);
  return call;
}

/**
 * Reads the record of a typed call.
 *
 * @param value - Any value
 * @returns The record, or `undefined` when `value` is not a typed call
 */
export function callMark(value: unknown): CallMark | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as { readonly [CALL]?: CallMark })[CALL];
}

/**
 * Records that a declaration named its schema.
 *
 * Placement under `defineConfig({ namespace })` moves what the declaration left at the default.
 * What it named stays where it said. The flag is not part of the catalog, so the hash is the same.
 *
 * @param routine - The handle `fn()` returned
 */
export function pinNamespace(routine: object): void {
  put(routine, NAMED, true);
}

/**
 * Reports whether a declaration named its schema.
 *
 * @param routine - A `schema({ functions })` entry
 * @returns `true` when `fn({ namespace })` was given
 */
export function namesNamespace(routine: unknown): boolean {
  if (typeof routine !== "object" && typeof routine !== "function") return false;
  return routine !== null && (routine as { readonly [NAMED]?: unknown })[NAMED] === true;
}
