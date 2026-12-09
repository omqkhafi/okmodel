/**
 * What a primary key says when an update cannot change it.
 *
 * One place for the three refusals that name a primary key: the single update, the validator,
 * and an upsert's `update`. A key that is also in the partition key can move a row, and the
 * others stay refused with the reason, so the caller knows which column to use.
 */

import type { ColumnModel, TableModel } from "../dialects/pg/model.js";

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
