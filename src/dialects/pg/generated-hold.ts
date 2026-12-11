/**
 * Holds a generated expression until tooling prints it.
 *
 * `sql` text is stored as written. An expression or a where object is kept
 * in {@link heldGenerated} and the catalog stores `#` plus the index.
 */

import { heldToken } from "../../contracts/catalog/held.js";
import { refuseValue } from "../../contracts/option.js";
import { filled, isSqlText } from "./sql-text.js";
import type { ColumnHandle } from "./table.js";

/** One held value and the field-to-SQL map that prints it. */
export const heldGenerated: {
  value: unknown;
  names: (field: string) => string;
}[] = [];

/**
 * Turns a generated callback into catalog text.
 *
 * @param build - Callback `.generated()` stored
 * @param columns - Column handles
 * @param names - Field name to SQL name
 * @returns SQL text, or `#` plus an index into {@link heldGenerated}
 */
export function holdGenerated(
  build: (columns: Readonly<Record<string, ColumnHandle>>) => unknown,
  columns: Readonly<Record<string, ColumnHandle>>,
  names: (field: string) => string,
): string {
  const value = build(columns);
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
