/**
 * `keep` on `watch.feed`.
 *
 * A number is milliseconds. A string is digits and `ms`, `s`, `m`, `h`, or `d`.
 */

import { parseDuration } from "../../contracts/option.js";

/**
 * Parses a feed retention duration.
 *
 * @param value - The `keep` option
 * @returns The canonical text and the length in milliseconds, or `undefined`
 */
export function parseKeep(
  value: unknown,
): { readonly text: string; readonly ms: number } | undefined {
  const ms = parseDuration(value);
  if (ms === undefined || !(ms > 0)) return undefined;
  if (typeof value === "number") return { text: `${String(value)}ms`, ms };
  if (typeof value !== "string") return undefined;
  return { text: value, ms };
}
