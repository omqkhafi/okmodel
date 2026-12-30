/**
 * The record a typed function call carries.
 *
 * `fn()` returns a `sql` fragment for a call, and a fragment keeps text and parameters, not the
 * function it names. A policy has to store that function, as a trigger does, so the call carries
 * a record under a `WeakMap` key. The index printer reads it from here and does not import
 * `fn()`, so a schema without a function loads nothing.
 *
 * An `okmodel/expr` value, such as a handle of a signed session, carries the record on its node. A
 * helper keeps the nodes of its operands, so the record is there inside any expression.
 */

import { isExpr, nodeOf } from "../expr/brand.js";
import { quoteIdent } from "../quote.js";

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
  /** Print the call as `(select call)`, an InitPlan the planner evaluates once per statement. */
  readonly select?: true;
};

/**
 * The keys are global symbols, like the mark on `sql` text and on an expression. The schema file
 * and the CLI that reads it can load two copies of this module, and a `WeakMap` in one copy would
 * not see what the other wrote.
 */
const CALL = Symbol.for("okmodel.fn.call");
const NAMED = Symbol.for("okmodel.fn.namespace");
const SOURCES = Symbol.for("okmodel.catalog.sources");

function put(target: object, key: symbol, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: false, configurable: true });
}

/** The object that holds the record: the node of an expression, or the value itself. */
function holder(value: object): object {
  return isExpr(value) ? nodeOf(value) : value;
}

/**
 * Records the function a call names.
 *
 * @param call - The value `fn()` returned for the call, or an expression
 * @param mark - Function and arguments
 * @returns `call`
 */
export function markCall<T extends object>(call: T, mark: CallMark): T {
  put(holder(call), CALL, mark);
  return call;
}

/**
 * Records a call that exists only while `read` answers.
 *
 * `rlsTenancy().tenant` is the setting read on a plain schema and a call to the tenant getter on a
 * signed one, and the schema says which after the value was made. The record is read each time.
 *
 * @param call - The value to mark
 * @param read - The call, or `undefined` while the value is not a call
 * @returns `call`
 */
export function markCallWhen<T extends object>(call: T, read: () => CallMark | undefined): T {
  Object.defineProperty(holder(call), CALL, { get: read, enumerable: false, configurable: true });
  return call;
}

/**
 * Reads the record of a typed call.
 *
 * @param value - Any value, or the node of an expression
 * @returns The record, or `undefined` when `value` is not a typed call
 */
export function callMark(value: unknown): CallMark | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return (holder(value) as { readonly [CALL]?: CallMark })[CALL];
}

/**
 * Keeps what the author passed for an object's SQL beside the object: `sql` text, an expression,
 * a where object, or a handle. The catalog stores the printed text, which no longer says which
 * functions and views it names. The compiler reads this once every object exists.
 *
 * @param object - A catalog object, or the input one is made from
 * @param values - What the author passed. `undefined` entries are ignored
 * @returns `object`
 */
export function noteSources<T extends object>(object: T, values: readonly unknown[]): T {
  const given = values.filter((value) => value !== undefined);
  if (given.length > 0) put(object, SOURCES, given);
  return object;
}

/**
 * Reads what {@link noteSources} kept.
 *
 * @param object - A catalog object, or the input one is made from
 * @returns The values, or an empty list
 */
export function sourcesOf(object: object): readonly unknown[] {
  return (object as { readonly [SOURCES]?: readonly unknown[] })[SOURCES] ?? [];
}

/**
 * A signed getter's call as a view and a query write it.
 *
 * A call in `public` is unquoted: a view in a database holds that text, and it is part of the
 * catalog hash.
 *
 * @param schema - The catalog namespace
 * @param name - Getter name, `okm_ctx_*`
 */
export function getterSql(schema: string, name: string): string {
  if (schema === "public") return `(select public.${name}())`;
  return `(select ${quoteIdent(schema)}.${quoteIdent(name)}())`;
}

/**
 * The `typed` argument of `printNode` for a view and a query: a signed handle and a signed
 * `tenancy.tenant` print as their getter's call. A node with no record prints as it is.
 *
 * @param schema - The catalog namespace
 */
export function getterPrinter(schema: string): (node: object) => string | undefined {
  return (node) => {
    const mark = callMark(node);
    return mark === undefined ? undefined : getterSql(schema, mark.name);
  };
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
