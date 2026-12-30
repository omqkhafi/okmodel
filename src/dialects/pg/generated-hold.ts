/**
 * Holds a generated expression until tooling prints it.
 *
 * `sql` text is stored as written. An expression or a where object is kept
 * in {@link heldGenerated} and the catalog stores `#` plus the index.
 */

import { heldToken } from "../../contracts/catalog/held.js";
import { refuseValue } from "../../contracts/option.js";
import { filled, isSqlText } from "./sql-text.js";

/** One held value and the field-to-SQL map that prints it. */
export const heldGenerated: {
  value: unknown;
  names: (field: string) => string;
}[] = [];

/**
 * Turns a generated expression into catalog text.
 *
 * @param value - What the callback `.generated()` stored returned
 * @param names - Field name to SQL name
 * @returns SQL text, or `#` plus an index into {@link heldGenerated}
 */
export function holdGenerated(value: unknown, names: (field: string) => string): string {
  if (typeof value === "string") {
    refuseValue(
      ".generated()",
      "an expression",
      value,
      "Pass a sql fragment: sql`...`. A bare string is not SQL.",
    );
  }
  if (isSqlText(value)) return filled(value.text, "A generated expression");
  const id = heldGenerated.length;
  heldGenerated.push({ value, names });
  return heldToken(id);
}

/**
 * {@link holdGenerated} that keeps the text per owner, so a second compile of one
 * column reads the same placeholder and holds nothing new.
 *
 * @returns A holder with its own memory
 */
export function holdOnce(): (owner: object, ...held: Parameters<typeof holdGenerated>) => string {
  const texts = new WeakMap<object, string>();
  return (owner, value, names) => {
    let text = texts.get(owner);
    if (text === undefined) texts.set(owner, (text = holdGenerated(value, names)));
    return text;
  };
}
