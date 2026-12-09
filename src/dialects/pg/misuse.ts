/**
 * Column and codec failures from spec section 21 (D130).
 *
 * OKM1060 is an invalid definition. OKM1061 is an option the types accept and
 * this version does not implement. OKM1210 is a value a codec rejects.
 * Messages name the accepted values. {@link primaryKeyReason} words the clause of the three
 * refusals that name a primary key, so the single update, the validator, and an upsert agree.
 */

import { OkmError } from "../../contracts/error.js";
import type { ColumnModel, TableModel } from "./model.js";

/** Invalid length, precision, scale, rank, qualifier, value list, or option. */
const COLUMN_DEFINITION_CODE = "OKM1060";

/** An option the types accept and this version does not implement. */
const RESERVED_OPTION_CODE = "OKM1061";

/** A codec rejected a value. */
const CODEC_VALUE_CODE = "OKM1210";

/**
 * Marker the guarded sum of `inc` on a number-mode `bigint` column puts in the text it asks
 * PostgreSQL to read as an `integer` when the total leaves the safe range. `mapPostgresError`
 * reads it back as OKM1210 (R3-05).
 */
export const INC_RANGE_MARKER = "okm:inc:";

/**
 * Throws OKM1060.
 *
 * @param message - What is wrong with the definition, including accepted values
 * @param fix - What to write instead, when the message alone does not say
 */
export function definition(message: string, fix?: string): never {
  throw new OkmError(COLUMN_DEFINITION_CODE, message, {
    fix: {
      summary: fix ?? "Use a value the message lists as accepted, or leave the option out.",
    },
  });
}

type IndexMarked = {
  readonly name: string;
  readonly options?: { readonly tenantIndexes?: unknown };
};

/**
 * Refuses `tenantIndexes` on a global table.
 *
 * The rewrite returns before that flag is read, so a silent option would
 * look like it applied.
 *
 * @param item - The global table
 */
export function refuseGlobalTenantIndexes(item: IndexMarked): void {
  if (item.options?.tenantIndexes !== undefined) {
    definition(`Table ${item.name} sets tenantIndexes, and the table is global.`);
  }
}

/**
 * Throws OKM1061.
 *
 * @param message - Which option the types accept and this version does not implement
 * @param fix - What to write instead
 */
export function unavailable(message: string, fix: string): never {
  throw new OkmError(RESERVED_OPTION_CODE, message, { fix: { summary: fix } });
}

/**
 * Throws OKM1210.
 *
 * @param message - What the codec refused, including accepted values
 */
export function rejected(message: string): never {
  throw new OkmError(CODEC_VALUE_CODE, message, {
    fix: { summary: "Pass a value the message lists as accepted." },
  });
}

/**
 * Names a rejected input for a message, so a string that reads like the
 * accepted value (`"true"`, `"5"`) is not mistaken for it.
 *
 * @param value - What the caller passed
 * @returns `the string "x"`, `the number 1`, or the plain text
 */
export function shown(value: unknown): string {
  if (typeof value === "string") return `the string ${JSON.stringify(value)}`;
  return typeof value === "number" ? `the number ${String(value)}` : String(value);
}

/**
 * Decodes the text of a `count`, a `countDistinct`, or a window count to a number.
 *
 * The same safe-integer check as a `bigint` read as a number: a count past 2^53 is OKM1210 and
 * never a rounded number.
 *
 * @param wire - Decimal text from `count(*)`, or null for no row
 * @returns A safe integer, and 0 for null
 */
export function decodeCount(wire: string | null | undefined): number {
  if (wire === null || wire === undefined) return 0;
  const value = Number(wire);
  if (!Number.isSafeInteger(value)) {
    rejected(
      `count ${wire} must be an integer from ${String(Number.MIN_SAFE_INTEGER)} to ${String(Number.MAX_SAFE_INTEGER)} when it is read as a number. Narrow the rows with where, or read it as a string: run the count through raw() with codecs.bigint set to "string".`,
    );
  }
  return value;
}

/**
 * The clause that completes `Field T.f ...` for a primary key an update does not change.
 *
 * @param model - Table being written
 * @param column - Primary-key column the input names
 * @param upsert - The write is an upsert, which never moves a row
 * @returns `is a primary key`, with the partition reason when the table is partitioned
 */
export function primaryKeyReason(model: TableModel, column: ColumnModel, upsert = false): string {
  const key = model.partitionKey;
  if (key === undefined) return "is a primary key";
  if (column.move === true) {
    return `is a primary key and a partition key. ${upsert ? "An upsert" : "This write"} cannot move a row`;
  }
  return `is a primary key outside the partition key (${key.join(", ")}). Only a column in both the primary key and the partition key can move a row`;
}
