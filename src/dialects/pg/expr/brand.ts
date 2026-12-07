/**
 * The mark an `okmodel/expr` value carries.
 *
 * An expression is a plain object keyed by one global symbol. Reading it needs only that symbol,
 * so the index printer and the exclusion checker import this file and not `okmodel/expr`: an app
 * that never builds an expression does not load the helpers.
 */

import type { Expr, Node } from "./index.js";

/** The key an expression's node sits under. */
export const EXPR = Symbol.for("okmodel.expr");

/** Output name set by `Expr.as`. Not enumerable, so node equality ignores it. */
export const EXPR_AS = Symbol.for("okmodel.expr.as");

/**
 * Reports whether `value` came from a helper of `okmodel/expr`.
 *
 * @param value - Any value
 * @returns `true` for an expression
 */
export function isExpr(value: unknown): value is Expr {
  return typeof value === "object" && value !== null && EXPR in value;
}

/**
 * Reads the plain data node of an expression.
 *
 * @param value - An expression
 * @returns The node `okmodel/migrate` prints
 */
export function nodeOf(value: Expr): Node {
  return value[EXPR];
}
