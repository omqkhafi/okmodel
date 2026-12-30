/**
 * JSON text with sorted keys, for comparing two parts of a definition.
 */

/**
 * Prints a value so that two values with the same content print the same.
 *
 * @param value - Any part of a catalog object. A field that is `undefined` is left out
 * @param text - Rewrites each string first
 * @returns JSON text with the keys of every object sorted
 */
export function stable(value: unknown, text?: (part: string) => string): string {
  return JSON.stringify(order(value, text));
}

function order(value: unknown, text?: (part: string) => string): unknown {
  if (typeof value === "string") return text === undefined ? value : text(value);
  if (Array.isArray(value)) return value.map((item) => order(item, text));
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) next[key] = order(record[key], text);
    return next;
  }
  return value;
}
