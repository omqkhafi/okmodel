/**
 * The SQL text a column, a constraint, and an index store, and the calls in it.
 *
 * A typed call such as `up(ident("k"))` prints with the schema of its function. When the function
 * is created in another schema, the text has to follow it.
 */

import type {
  ColumnObject,
  ConstraintObject,
  DependencyEdge,
  IndexObject,
} from "../../contracts/catalog/types.js";
import { getterSql } from "./fn/call-mark.js";
import { quoteIdent } from "./quote.js";

type TablePart = ColumnObject | ConstraintObject | IndexObject;

/**
 * One part of a table with each SQL expression it stores passed through `map`.
 *
 * @param object - A column, a constraint, or an index
 * @param map - Rewrites one expression
 */
export function mapPartText(object: TablePart, map: (text: string) => string): TablePart {
  if (object.kind === "column") {
    const { defaultExpression, generated, series } = object.definition;
    return {
      ...object,
      definition: {
        ...object.definition,
        ...(defaultExpression === undefined ? {} : { defaultExpression: map(defaultExpression) }),
        ...(generated === undefined
          ? {}
          : { generated: { ...generated, expression: map(generated.expression) } }),
        ...(series?.when === undefined ? {} : { series: { ...series, when: map(series.when) } }),
      },
    };
  }
  if (object.kind === "constraint") {
    const { expression, exclusion } = object.definition;
    return {
      ...object,
      definition: {
        ...object.definition,
        ...(expression === undefined ? {} : { expression: map(expression) }),
        ...(exclusion === undefined
          ? {}
          : {
              exclusion: exclusion.map((element) =>
                element.expression === undefined
                  ? element
                  : { ...element, expression: map(element.expression) },
              ),
            }),
      },
    };
  }
  const { expression, predicate, elements } = object.definition;
  return {
    ...object,
    definition: {
      ...object.definition,
      ...(expression === undefined ? {} : { expression: map(expression) }),
      ...(predicate === undefined ? {} : { predicate: map(predicate) }),
      ...(elements === undefined
        ? {}
        : {
            elements: elements.map((element) =>
              element.expression === undefined
                ? element
                : { ...element, expression: map(element.expression) },
            ),
          }),
    },
  };
}

/**
 * Aims the typed calls of placed functions at the schema each one is in.
 *
 * `schema()` compiles `public`, so a call prints `"public"."up"(` until its function is placed.
 *
 * @param text - A stored expression
 * @param uses - What the object uses, already placed
 */
export function callsPlaced(text: string, uses: readonly DependencyEdge[]): string {
  let next = text;
  for (const { target } of uses) {
    if (target.kind !== "function" || target.namespace.form !== "static") continue;
    if (target.namespace.name === "public") continue;
    const name = quoteIdent(target.name);
    next = next.replaceAll(
      `${quoteIdent("public")}.${name}(`,
      `${quoteIdent(target.namespace.name)}.${name}(`,
    );
  }
  return next;
}

/**
 * {@link callsPlaced} for a view, which writes a signed getter as {@link getterSql} does.
 *
 * @param query - A view body
 * @param uses - What the view uses, already placed
 */
export function gettersPlaced(query: string, uses: readonly DependencyEdge[]): string {
  let next = query;
  for (const { target } of uses) {
    if (target.kind !== "function" || target.namespace.form !== "static") continue;
    next = next.replaceAll(
      getterSql("public", target.name),
      getterSql(target.namespace.name, target.name),
    );
  }
  return next;
}
