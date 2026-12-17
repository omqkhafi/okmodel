/**
 * numeric, real, and double precision.
 */

import { closedKeys, refuseValue } from "../../contracts/option.js";
import { type ColumnBuilder, type PlainFlags, required } from "./column.js";
import { decimalText } from "./finite.js";
import { definition, rejected, unreadable } from "./misuse.js";

/** How a numeric value is represented in TypeScript. */
export type NumericAs = "string" | "number";

/** TypeScript value for a numeric codec mode. */
export type NumericValue<TAs extends NumericAs> = TAs extends "number" ? number : string;

/**
 * Decimal text of a numeric column that `defaults.numeric` can remap.
 *
 * A plain string is one of these. `{ as: "string" }` is a plain string, so a
 * column option wins over the schema default.
 */
export type NumericText = string & {
  padEnd(maxLength: number, fillString?: string, okm?: "okm-numeric"): string;
};

/**
 * Exact numeric. The default codec is a decimal string.
 *
 * @typeParam TAs - `string` or `number`
 * @param precision - Total digits, with `scale`
 * @param scale - Digits after the decimal point
 * @param options - Codec selection
 * @returns A numeric column
 */
export function numeric<const O extends { readonly as?: NumericAs } | undefined = undefined>(
  precision?: number,
  scale?: number,
  options?: O,
): ColumnBuilder<NumericResolved<O>, PlainFlags> {
  if (typeof precision === "object" && precision !== null) {
    refuseValue(
      "t.numeric()",
      "its precision",
      precision,
      "Pass precision and scale before the options: t.numeric(10, 2, { as }).",
    );
  }
  closedKeys("t.numeric()", options, ["as"]);
  const baseType = numericType(precision, scale);
  if (options?.as === "number") {
    return required({
      baseType,
      encode: encodeNumericNumber,
      decode: decodeNumericNumber,
      sqlForm: "raw",
      typeLabel: "number",
    }) as unknown as ColumnBuilder<NumericResolved<O>, PlainFlags>;
  }
  if (options !== undefined && options.as !== undefined && options.as !== "string") {
    definition(`numeric as ${String(options.as)} must be string or number.`);
  }
  return required({
    baseType,
    encode: encodeNumericString,
    decode: decodeNumericString,
    sqlForm: "raw",
    ...(options?.as === "string"
      ? { typeLabel: "string" as const }
      : { applyDefaultCodec: applyNumericDefault }),
  }) as unknown as ColumnBuilder<NumericResolved<O>, PlainFlags>;
}

type NumericResolved<O> = O extends { readonly as: infer A }
  ? A extends "number"
    ? number
    : string
  : NumericText;

/**
 * Codec a bare numeric column installs when `defaults.numeric` is `number`.
 *
 * @param codecs - Schema defaults
 * @returns Encode, decode, and the type label, or nothing when the default is `string`
 */
function applyNumericDefault(codecs: { readonly numeric: string }):
  | {
      readonly encode: (value: never) => string;
      readonly decode: (wire: string) => number;
      readonly typeLabel: "number";
    }
  | undefined {
  if (codecs.numeric === "number") return numericCodec();
  return undefined;
}

/**
 * Codec for `as: "number"`.
 *
 * @returns Encode, decode, and the type label
 */
function numericCodec(): {
  readonly encode: (value: never) => string;
  readonly decode: (wire: string) => number;
  readonly typeLabel: "number";
} {
  return {
    encode: encodeNumericNumber as (value: never) => string,
    decode: decodeNumericNumber,
    typeLabel: "number",
  };
}

/**
 * Single-precision float.
 *
 * @returns A real column
 */
export function real(): ColumnBuilder<number, PlainFlags> {
  return required({
    baseType: "real",
    encode: (value) => decimalText(value, "real"),
    decode: (wire) => decodeFinite(wire, "real"),
    sqlForm: "raw",
  });
}

/**
 * Double-precision float.
 *
 * @returns A double precision column
 */
export function double(): ColumnBuilder<number, PlainFlags> {
  return required({
    baseType: "double precision",
    encode: (value) => decimalText(value, "double"),
    decode: (wire) => decodeFinite(wire, "double"),
    sqlForm: "raw",
  });
}

/**
 * Encodes a canonical numeric literal.
 *
 * @param value - Decimal text
 * @returns The same spelling when it is a numeric literal
 */
export function encodeNumericString(value: string): string {
  if (typeof value !== "string" || !numericText().test(value)) {
    rejected(`numeric ${value} must be a decimal literal, for example 1, -2.5, or 1e-3.`);
  }
  return value;
}

/**
 * Decodes the text of a numeric to the same string.
 *
 * PostgreSQL 14 and later store `NaN`, `Infinity`, and `-Infinity` in a numeric and print them
 * with those spellings, and a read returns them as they are. A write still refuses them
 * ({@link encodeNumericString}, `decision:a-numeric-reads-nan-and-infinity-and-a-write-still-refuses`).
 *
 * @param wire - Decimal text, or one of the three non-finite spellings
 * @returns The same spelling
 */
export function decodeNumericString(wire: string): string {
  if (!readsAsNumeric(wire)) unreadableNumeric();
  return wire;
}

/**
 * Encodes a finite number as a numeric literal.
 *
 * @param value - Finite number
 * @returns Decimal text
 */
function encodeNumericNumber(value: number): string {
  return decimalText(value, "numeric");
}

/**
 * Decodes the text of a numeric to a number.
 *
 * `NaN`, `Infinity`, and `-Infinity` read as the JavaScript values of those names. Precision
 * past a JavaScript number is lost. The string codec is the default.
 *
 * @param wire - Decimal text, or one of the three non-finite spellings
 * @returns A number
 */
function decodeNumericNumber(wire: string): number {
  if (!readsAsNumeric(wire)) unreadableNumeric();
  return Number(wire);
}

/**
 * Whether the server's text for a numeric is one this codec reads.
 *
 * @param wire - Text from the server
 * @returns True for a decimal literal and for `NaN`, `Infinity`, and `-Infinity`
 */
function readsAsNumeric(wire: unknown): boolean {
  return (
    typeof wire === "string" &&
    (numericText().test(wire) || wire === "NaN" || wire === "Infinity" || wire === "-Infinity")
  );
}

function unreadableNumeric(): never {
  return unreadable("numeric", "must be a decimal number, NaN, Infinity, or -Infinity");
}

function numericType(precision: number | undefined, scale: number | undefined): string {
  if (precision === undefined && scale === undefined) {
    return "numeric";
  }
  if (
    precision === undefined ||
    !Number.isInteger(precision) ||
    precision < 1 ||
    precision > 1000
  ) {
    definition(`numeric precision ${String(precision)} must be an integer from 1 to 1000.`);
  }
  if (scale === undefined) {
    return `numeric(${String(precision)})`;
  }
  if (!Number.isInteger(scale) || scale < 0 || scale > precision) {
    definition(`numeric scale ${String(scale)} must be an integer from 0 to ${String(precision)}.`);
  }
  return `numeric(${String(precision)},${String(scale)})`;
}

function decodeFinite(wire: string, role: string): number {
  const value = Number(wire);
  if (!Number.isFinite(value)) {
    unreadable(role, "must be a finite number");
  }
  return Object.is(value, -0) ? 0 : value;
}

function numericText(): RegExp {
  numericPattern ??= /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
  return numericPattern;
}

let numericPattern: RegExp | undefined;
