/**
 * Date and time codecs a client loads when it connects (D321).
 *
 * ISO decode, `Date`, and Temporal. `time.ts` keeps only the ISO encode a
 * literal default needs, so a graph that never queries does not carry these.
 */

import { rejected, shown } from "./misuse.js";
import { decodeTemporal, encodeTemporal } from "./temporal.js";
import type { TimeKind, TimeMode, TimePrecision } from "./time.js";

/**
 * Encodes a `Date` or a Temporal value.
 *
 * A `Date` is written as UTC. `timestamp` drops the `Z` and `date` keeps the
 * UTC day. A value of another type is refused, not converted.
 *
 * @param kind - Column type
 * @param mode - `date` or `temporal`
 * @param value - Application value
 * @param digits - Fractional digits for Temporal, or full precision
 * @param label - `table.field`, for the message
 * @returns Wire text
 */
export function encodeTime(
  kind: TimeKind,
  mode: TimeMode,
  value: unknown,
  digits: TimePrecision | undefined,
  label?: string,
): string {
  if (mode !== "iso" && isInfinity(value)) noInfinity(kind, mode, value, "write", label);
  if (mode === "temporal") return encodeTemporal(kind, value, digits);
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    rejected(`${kind} takes a valid Date, not ${shown(value)}.`);
  }
  const text = value.toISOString();
  return kind === "date" ? text.slice(0, 10) : kind === "timestamp" ? text.slice(0, -1) : text;
}

/**
 * Decodes wire text in one mode.
 *
 * @param kind - Column type
 * @param mode - Column mode
 * @param wire - Text from Postgres or from `to_char`
 * @param label - `table.field`, for the message
 * @returns ISO text, a `Date`, or a Temporal value
 */
export function decodeTime(kind: TimeKind, mode: TimeMode, wire: string, label?: string): unknown {
  if (mode !== "iso" && isInfinity(wire)) noInfinity(kind, mode, wire, "read", label);
  if (mode === "temporal") return decodeTemporal(kind, wire);
  if (kind === "timestamptz") {
    const text = instantText(wire);
    return mode === "date" ? new Date(text) : text;
  }
  if (kind === "date") return mode === "date" ? new Date(wire) : wire;
  const text = localText(wire);
  return mode === "date" ? new Date(`${text}Z`) : text;
}

function isInfinity(value: unknown): value is "infinity" | "-infinity" {
  return value === "infinity" || value === "-infinity";
}

/**
 * Refuses `infinity` in a mode that has no value for it (OKM1210). A `Date`
 * and a Temporal value are finite, and a database value is never read as null.
 */
function noInfinity(
  kind: TimeKind,
  mode: TimeMode,
  word: string,
  action: "read" | "write",
  label: string | undefined,
): never {
  rejected(
    `${label === undefined ? `A ${kind} column` : `Field ${label}`} cannot ${action} ${word} in mode ${mode}: ${mode === "date" ? "a Date" : "a Temporal value"} has no value for it. Use mode iso for a ${kind} column that holds infinity.`,
  );
}

/**
 * ISO text of a timestamp or a time of day: `T` between date and time, and
 * six fractional digits. Text it does not recognise is returned as sent.
 *
 * @param wire - Text from Postgres or from `to_char`
 * @returns `2026-11-03T09:00:53.582634` or `09:00:53.582634`
 */
export function localText(wire: string): string {
  const match = /^(.*\d:\d\d)(?:\.(\d+))?$/.exec(wire.replace(" ", "T"));
  return match === null ? wire : `${match[1] ?? ""}.${(match[2] ?? "").padEnd(6, "0")}`;
}

/**
 * ISO text of an instant in UTC: `2026-11-03T09:00:53.582634Z`.
 *
 * Postgres sends `2026-11-03 09:00:53.582634+00`. Another offset, seconds
 * included, is moved to UTC and the microseconds are kept. `infinity` and BC dates come back as sent.
 *
 * @param wire - Text from Postgres or from `to_char`
 * @returns ISO-8601 instant text
 */
export function instantText(wire: string): string {
  const match = /^(.+?)(Z|[+-][\d:]+)$/.exec(wire);
  if (match === null) return wire;
  const local = localText(match[1] ?? "");
  const zone = match[2] ?? "";
  if (/^(Z|[+-]00(:00)*)$/.test(zone)) return `${local}Z`;
  // `+HH`, `+HH:MM`, or `+HH:MM:SS`. A zone with a seconds part is a local mean time
  // before standardisation: `Asia/Riyadh` printed a 1900 instant as `+03:06:52`.
  const parts = /^([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?$/.exec(zone);
  if (parts === null) return wire;
  const offset =
    (Number(parts[2]) * 3600 + Number(parts[3] ?? 0) * 60 + Number(parts[4] ?? 0)) *
    (parts[1] === "-" ? -1 : 1);
  const at = Date.parse(`${local.slice(0, 19)}Z`) - offset * 1000;
  return Number.isNaN(at) ? wire : `${new Date(at).toISOString().slice(0, 19)}${local.slice(19)}Z`;
}
