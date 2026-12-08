/**
 * Codec encode that keeps hidden and sensitive values out of OKM1210 messages.
 *
 * Shared by writes and by read/write error scrubbing. Kept out of the featureless
 * startup graph: only the write and exposure chunks import it.
 */

import { OkmError } from "../contracts/error.js";
import type { ColumnModel } from "../dialects/pg/model.js";

/**
 * Encodes a column value.
 *
 * A hidden or sensitive codec rejection whose message names the submitted value becomes
 * `Field <field> was rejected.` Any other OKM1210 for a decimal or an offset-less instant names
 * the column and says what the column takes (see {@link describedRefusal}).
 *
 * @param column - Column being encoded
 * @param value - Caller value
 * @returns Wire text
 */
export function encodeColumn(column: ColumnModel, value: unknown): string {
  try {
    return column.encode(value);
  } catch (error) {
    if (!(error instanceof OkmError) || error.code !== "OKM1210") throw error;
    if (column.hidden || column.sensitive) {
      if (mentionsValue(error.message, value)) throw rejectedField(error, column.field);
      throw error;
    }
    throw describedRefusal(column, value, error);
  }
}

/** What the caller passed, for a message. The dialect's `shown` is out of this file's graph. */
function passed(value: unknown): string {
  if (typeof value === "string") return `the string ${JSON.stringify(value)}`;
  return typeof value === "number" ? `the number ${String(value)}` : String(value);
}

/** A `timestamptz` text with a date and a time and no `Z` or offset. */
const NO_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

/**
 * Names the column and the accepted form for the two refusals people hit most.
 *
 * A JS number on a `numeric` column that reads as a string, and a `timestamptz` text without a
 * `Z` or an offset. Any other refusal is returned as it is.
 *
 * @param column - Column being encoded
 * @param value - Caller value, which the message repeats
 * @param error - The codec's OKM1210
 * @returns A new OKM1210 with the same fix, or `error`
 */
function describedRefusal(column: ColumnModel, value: unknown, error: OkmError): OkmError {
  const type = column.dataType.toLowerCase();
  let message: string | undefined;
  if (/^(numeric|decimal)\b/.test(type) && error.message.includes("must be a decimal literal")) {
    message = `Field ${column.field} is numeric and takes a decimal string such as "12.50", not ${passed(value)}.`;
  } else if (type.startsWith("timestamptz") && typeof value === "string" && NO_OFFSET.test(value)) {
    message = `Field ${column.field} is a timestamptz and ${JSON.stringify(value)} has no UTC offset. Add Z or an offset such as +03:00, for example ${value}Z.`;
  }
  if (message === undefined) return error;
  return new OkmError(error.code, message, { kind: error.kind, fix: error.fix, cause: error });
}

/**
 * Rewrites an OKM1210 whose message still names a submitted sensitive value.
 *
 * @param error - Codec or scrubbed failure
 * @param field - Column field name
 * @param value - Submitted value that may appear in the message
 * @returns The same error, or `Field <field> was rejected.`
 */
export function scrubCodecEcho(error: OkmError, field: string, value: unknown): OkmError {
  if (error.code !== "OKM1210" || !mentionsValue(error.message, value)) return error;
  return rejectedField(error, field);
}

function mentionsValue(message: string, value: unknown): boolean {
  if (typeof value === "string") return value.length > 0 && message.includes(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    const text = String(value);
    return text.length > 0 && message.includes(text);
  }
  return false;
}

function rejectedField(error: OkmError, field: string): OkmError {
  return new OkmError(error.code, `Field ${field} was rejected.`, {
    kind: error.kind,
    fix: error.fix,
  });
}
