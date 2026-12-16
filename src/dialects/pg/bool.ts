/**
 * boolean and bytea.
 */

import { type ColumnBuilder, type PlainFlags, required } from "./column.js";
import { rejected, shown, unreadable } from "./misuse.js";

/**
 * Boolean.
 *
 * @returns A boolean column
 */
export function boolean(): ColumnBuilder<boolean, PlainFlags> {
  return required({
    baseType: "boolean",
    encode: (value: boolean) => encodeBoolean(value),
    decode: decodeBoolean,
    named: (label) => (value: boolean) => encodeBoolean(value, label),
    sqlForm: "raw",
  });
}

/**
 * Binary data. Wire text is `\x` plus lowercase hex.
 *
 * @returns A bytea column
 */
export function bytea(): ColumnBuilder<Uint8Array, PlainFlags> {
  return required({
    baseType: "bytea",
    encode: encodeBytea,
    decode: decodeBytea,
    accepts: ["Uint8Array"],
    sqlForm: "quote",
  });
}

/**
 * Encodes true or false. Nothing else is a boolean: not `"false"`, not `0`.
 *
 * @param value - Boolean
 * @param label - `table.field`, for the message
 * @returns `true` or `false`
 */
function encodeBoolean(value: boolean, label?: string): string {
  if (value === true) return "true";
  if (value === false) return "false";
  rejected(
    `${label === undefined ? "boolean" : `Field ${label}`} takes true or false, not ${shown(value)}.`,
  );
}

/**
 * Decodes a boolean token.
 *
 * Accepts `true`, `false`, `t`, `f`, `1`, and `0`.
 *
 * @param wire - Boolean text
 * @returns A boolean
 */
function decodeBoolean(wire: string): boolean {
  if (wire === "true" || wire === "t" || wire === "1") {
    return true;
  }
  if (wire === "false" || wire === "f" || wire === "0") {
    return false;
  }
  unreadable("boolean", "must be true, false, t, f, 1, or 0");
}

/**
 * Encodes bytes as `\x` hex.
 *
 * @param value - Bytes
 * @returns Hex text
 */
function encodeBytea(value: Uint8Array): string {
  let hex = "";
  for (const byte of value) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `\\x${hex}`;
}

/**
 * Decodes `\x` hex into a new byte array.
 *
 * A server whose `bytea_output` is `escape` sends text this cannot read. The refusal names the
 * setting and never the bytes.
 *
 * @param wire - Hex text
 * @returns Bytes
 */
function decodeBytea(wire: string): Uint8Array {
  if (!wire.startsWith("\\x") || (wire.length - 2) % 2 !== 0) {
    unreadableBytea();
  }
  const bytes = new Uint8Array((wire.length - 2) / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    const hex = wire.slice(2 + index * 2, 4 + index * 2);
    const byte = Number.parseInt(hex, 16);
    if (!hexText().test(hex) || Number.isNaN(byte)) {
      unreadableBytea();
    }
    bytes[index] = byte;
  }
  return bytes;
}

function unreadableBytea(): never {
  unreadable(
    "bytea",
    "must be \\x followed by an even number of hex digits, and the server setting bytea_output must be hex",
    "Run SHOW bytea_output. Set it to hex for the role or the database, for example ALTER ROLE app SET bytea_output = 'hex'.",
  );
}

function hexText(): RegExp {
  hexPattern ??= /^[0-9a-f]{2}$/i;
  return hexPattern;
}

let hexPattern: RegExp | undefined;
