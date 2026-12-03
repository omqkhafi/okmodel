/**
 * Checking a wire value against a column kind.
 *
 * Only the engine reads this, so it loads with the engine and not at startup.
 */

import { PLAIN_DECIMAL, type Kind } from "./kinds.js";

/** Integer text. */
export const INTEGER_TEXT = /^-?\d+$/;

/** Bounds of the integer types, as 64-bit-safe values. */
export const INTEGER_RANGE: Readonly<Record<string, readonly [bigint, bigint]>> = {
  smallint: [-32_768n, 32_767n],
  integer: [-2_147_483_648n, 2_147_483_647n],
  bigint: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n],
};

/**
 * Checks a value's JavaScript type against a column kind.
 *
 * Runs on the Standard Schema path only, where the value came off the wire.
 * The value is neither null nor an operator. A range, a length, or a
 * precision is the derived rule's, not this one's.
 *
 * @param kind - The column kind
 * @param value - The value
 * @returns The issue key, or `undefined` when the type is right
 */
export function wireIssue(kind: Kind, value: unknown): string | undefined {
  switch (kind.k) {
    case "any":
    case "json":
      return undefined;
    case "text":
      if (typeof value !== "string") return "type";
      return kind.values !== undefined && !kind.values.includes(value) ? "picklist" : undefined;
    case "uuid":
      return typeof value === "string" ? undefined : "type";
    case "bool":
      return typeof value === "boolean" ? undefined : "type";
    case "int":
      if (kind.as === "number") return typeof value === "number" ? undefined : "type";
      if (kind.as === "bigint" && typeof value === "bigint") return undefined;
      return typeof value === "string" ? undefined : "type";
    case "float":
      return typeof value === "number" ? undefined : "type";
    case "numeric":
      if (kind.as === "number") return typeof value === "number" ? undefined : "type";
      if (typeof value !== "string") return "type";
      return PLAIN_DECIMAL.test(value) ? undefined : "precision";
    case "time":
      return timeOk(kind, value) ? undefined : "type";
    case "array":
      if (!Array.isArray(value)) return "type";
      for (const item of value) {
        if (item !== null && wireIssue(kind.of, item) !== undefined) return "type";
      }
      return undefined;
  }
}

function timeOk(kind: Kind & { readonly k: "time" }, value: unknown): boolean {
  if (typeof value === "string") return kind.mode !== "date" || isoDate(value) !== undefined;
  if (kind.mode === "date") return value instanceof Date && !Number.isNaN(value.getTime());
  if (kind.mode === "temporal") {
    return (
      typeof value === "object" &&
      value !== null &&
      kind.accepts?.includes(Object.prototype.toString.call(value).slice(8, -1)) === true
    );
  }
  return false;
}

function isoDate(text: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return undefined;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/**
 * Turns a checked wire value into the value the column's codec takes.
 *
 * Digit text becomes a `bigint` for a `bigint` column, and an ISO string
 * becomes a `Date` for a `date`-mode time column. Every other value is
 * returned as it is. Temporal text stays text.
 *
 * @param kind - The column kind
 * @param value - A value {@link wireIssue} accepted
 * @returns The value to store
 */
export function convert(kind: Kind, value: unknown): unknown {
  if (kind.k === "int" && kind.as === "bigint" && typeof value === "string") {
    return INTEGER_TEXT.test(value) ? BigInt(value) : value;
  }
  if (kind.k === "time" && kind.mode === "date" && typeof value === "string") {
    return isoDate(value) ?? value;
  }
  return value;
}
