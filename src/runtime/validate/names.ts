/**
 * Column names a validator is given.
 */

import { throwNamed } from "../../contracts/error.js";
import type { Base } from "./boundary.js";

/**
 * Checks that every name is a column of the table.
 *
 * A name the table does not have is OKM1120 with the accepted names and the
 * nearest column, so `pick("titel")` fails where it is written.
 *
 * @param base - The table
 * @param fields - Names given to `pick` or `omit`
 * @returns The same names
 */
export function named(base: Base, fields: readonly string[]): readonly string[] {
  const names = base.model.columns.map((column) => column.field);
  for (const field of fields) {
    if (names.includes(field)) continue;
    throwNamed(
      "OKM1120",
      field,
      names,
      `Field ${field} is not on ${base.table}. Accepted names: ${[...names].sort().join(", ")}.`,
      `Name a field of ${base.table}.`,
    );
  }
  return fields;
}
