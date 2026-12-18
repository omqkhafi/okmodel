/**
 * Marks that tell a column handle, an index call, and nothing else apart.
 *
 * A plain object with a `name` string is not a column. A plain object with
 * `columns` is not an index. Only the builders set these marks.
 */

import { refuseValue } from "../../contracts/option.js";
import type { ColumnHandle } from "./table.js";

const COLUMN = Symbol.for("okmodel.column");
const INDEX = Symbol.for("okmodel.index");

declare const columnBrand: unique symbol;
declare const indexBrand: unique symbol;

/** Present on a value {@link columnHandle} built. */
export type ColumnBrand = { readonly [columnBrand]: true };

/** Present on a value {@link index} built. */
export type IndexBrand = { readonly [indexBrand]: true };

/**
 * The mark {@link columnHandle} spreads onto a handle.
 *
 * @returns The mark
 */
export function columnBrandValue(): ColumnBrand {
  return { [COLUMN]: true } as unknown as ColumnBrand;
}

/**
 * The mark {@link index} spreads onto a call.
 *
 * @returns The mark
 */
export function indexBrandValue(): IndexBrand {
  return { [INDEX]: true } as unknown as IndexBrand;
}

/**
 * Reports whether `value` is a column handle.
 *
 * @param value - Any value
 * @returns `true` when {@link columnHandle} built it
 */
export function isColumnHandle(value: unknown): value is { readonly name: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly [COLUMN]?: unknown })[COLUMN] === true &&
    typeof (value as { readonly name?: unknown }).name === "string"
  );
}

/**
 * Reports whether `value` is an index call.
 *
 * @param value - Any value
 * @returns `true` when {@link index} built it
 */
export function isIndexCall(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly [INDEX]?: unknown })[INDEX] === true
  );
}

/**
 * Builds the column handle `indexes` and `checks` receive.
 *
 * @param name - SQL column name
 * @param extra - Order, nulls, or operator class already chosen
 * @returns A handle
 */
export function columnHandle(
  name: string,
  extra?: {
    readonly order?: "desc";
    readonly nulls?: "first" | "last";
    readonly opclass?: string;
    readonly dataType?: string;
  },
): ColumnHandle {
  return {
    ...columnBrandValue(),
    name,
    ...extra,
    desc: () => columnHandle(name, { ...extra, order: "desc" }),
    nullsFirst: () => columnHandle(name, { ...extra, nulls: "first" }),
    nullsLast: () => columnHandle(name, { ...extra, nulls: "last" }),
    ops: (opclass: string) => {
      if (typeof opclass !== "string" || opclass.length === 0) {
        refuseValue(
          "ops()",
          "an operator class",
          opclass,
          "Pass the operator class name, such as text_pattern_ops.",
        );
      }
      return columnHandle(name, { ...extra, opclass });
    },
  };
}
