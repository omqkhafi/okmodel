/**
 * The mark an `okmodel/expr` value carries.
 *
 * An expression is a plain object keyed by one global symbol. Reading it needs only that symbol,
 * so the index printer and the exclusion checker import this file and not `okmodel/expr`: an app
 * that never builds an expression does not load the helpers.
 */

import type { Cond, Expr } from "./index.js";
import type { Node } from "./node.js";

/** The key an expression's node sits under. */
export const EXPR = Symbol.for("okmodel.expr");

/** The key an expression's printer sits under. Not enumerable, like {@link EXPR_AS}. */
export const EXPR_PRINT = Symbol.for("okmodel.expr.print");

/**
 * Prints the nodes `okmodel/expr` makes: a node, the SQL of a `col` key, a printer for a `where`
 * object nested in `and()`, and the SQL of a node that carries a typed call.
 */
export type ExprPrinter = (
  node: Node,
  column: (name: string) => string,
  cond: (part: Cond) => string,
  typed?: (node: Node) => string | undefined,
) => string;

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

/**
 * Reads the printer an expression carries.
 *
 * `okmodel/expr` puts it on every value it makes, so the index printer never imports it: a plain
 * app, which builds no expression, does not load the printer.
 *
 * @param value - An expression
 * @returns The printer, or `undefined` for an object that only has the mark
 */
export function printerOf(value: Expr): ExprPrinter | undefined {
  return (value as { readonly [EXPR_PRINT]?: ExprPrinter })[EXPR_PRINT];
}
