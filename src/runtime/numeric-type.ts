/**
 * Column type checks `aggregate`, `runningTotal`, and `computed` share.
 *
 * Loaded by those lazy chunks. The startup graph does not import it.
 */

import { rejected } from "../dialects/pg/misuse.js";
import type { ColumnModel } from "../dialects/pg/model.js";
import { fail } from "./plan.js";

/** Column types `sum` and `avg` take. */
export const NUMERIC = /^(smallint|integer|bigint|real|double precision|numeric|decimal)\b/;

/** Column types with no order, so `min` and `max` refuse them. */
export const UNORDERED = /^(json|jsonb|bytea|point|line|tsvector)\b|\[\]$/;

/**
 * Names the JavaScript type a numeric column reads as: `number`, `string`, or another.
 *
 * @param column - A numeric column
 * @returns `typeof` the value its codec gives for `"0"`
 */
export function readsAs(column: ColumnModel): string {
  return typeof (column.decode?.("0") ?? "");
}

/** Column types whose total is a whole number, so a number reads it only up to 2^53. */
const WHOLE = /^(smallint|integer|bigint)\b/;

/**
 * Reads a `sum`, `avg`, `runningTotal`, or computed total with the JavaScript type the column has.
 *
 * A string column (`numeric`, or `bigint` as string) gets the exact text
 * Postgres returns, so no digit is lost. A number column gets a number. An
 * integer column that reads as a number refuses a total outside the safe
 * integer range with OKM1210, the same code `max` gives: a double cannot hold
 * the digits, so a rounded number would be a wrong answer. A column with
 * another codec has no honest total, so it is refused.
 *
 * @param column - The totaled column
 * @param name - `sum`, `avg`, or `runningTotal`
 * @returns The decoder for one wire value
 */
export function totalDecode(column: ColumnModel, name: string): (wire: string) => unknown {
  const kind = readsAs(column);
  if (kind === "string") return (wire) => wire;
  if (kind !== "number") {
    return fail(
      "OKM1124",
      `${name === "runningTotal" ? "runningTotal needs" : "sum and avg need"} a column whose value is a number or a string. ${column.field} reads as ${kind}.`,
    );
  }
  if (!WHOLE.test(column.dataType)) return (wire) => Number(wire);
  return (wire) => {
    const value = Number(wire);
    if (value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER) return value;
    return rejected(
      `${column.dataType} ${name} ${wire} must be ${name === "avg" ? "a number" : "an integer"} from ${String(Number.MIN_SAFE_INTEGER)} to ${String(Number.MAX_SAFE_INTEGER)} when as is number. Read ${column.field} as a string for the exact total.`,
    );
  };
}

/**
 * Encodes a count, sum, or avg operand: a finite number or a numeric string.
 *
 * @param value - The caller's operand
 * @returns The wire text
 */
export function numberText(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) return value;
  return fail("OKM1121", "A count, sum, or avg compares with a number or a numeric string.");
}
