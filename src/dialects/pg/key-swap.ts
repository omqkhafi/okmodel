/**
 * A primary key or `unique` built before the one it replaces is dropped.
 *
 * The new index is built concurrently while the old key still refuses duplicates.
 * One `alter table` then drops the old constraint and adds the new one on that
 * index, so no session sees the table without its key. `add constraint ... using
 * index` gives the index the constraint's name. A partition conversion and a
 * plain change of a key both use these.
 */

import type { ConstraintObject } from "../../contracts/catalog/types.js";
import { qualify } from "./ddl.js";
import { quoteIdent } from "./quote.js";

/** A constraint Postgres backs with a unique index. */
export function isKey(constraint: ConstraintObject): boolean {
  const kind = constraint.definition.constraintKind;
  return kind === "primaryKey" || kind === "unique";
}

/** Whether the index of the old key still is the index of the declared one. */
export function sameKey(old: ConstraintObject, next: ConstraintObject): boolean {
  const shape = ({ definition }: ConstraintObject): string =>
    JSON.stringify([
      definition.constraintKind,
      definition.columns,
      definition.nullsNotDistinct,
      definition.deferrable,
      definition.deferrable ? definition.initially : "",
      definition.withoutOverlaps === true,
    ]);
  return shape(old) === shape(next);
}

/**
 * The concurrent unique index a key takes over with `using index`.
 *
 * @param key - Declared key. A `without overlaps` key has no such index
 * @param schema - Schema of its table
 * @param indexName - Name the index is built under
 */
export function keyIndexSql(key: ConstraintObject, schema: string, indexName: string): string {
  const { definition } = key;
  const columns = definition.columns.map((column) => quoteIdent(column)).join(", ");
  const nulls = definition.nullsNotDistinct ? " nulls not distinct" : "";
  return `create unique index concurrently ${quoteIdent(indexName)} on ${qualify(schema, key.identity.parent.name)} (${columns})${nulls}`;
}

/**
 * The `alter table` action that adds a key on an index that is built.
 *
 * @param key - Declared key
 * @param name - Constraint name. The index takes it
 * @param indexName - Name the index was built under
 */
export function addKeyAction(key: ConstraintObject, name: string, indexName: string): string {
  const { definition } = key;
  const kind = definition.constraintKind === "primaryKey" ? "primary key" : "unique";
  const defer = definition.deferrable ? ` deferrable initially ${definition.initially}` : "";
  return `add constraint ${quoteIdent(name)} ${kind} using index ${quoteIdent(indexName)}${defer}`;
}

/** The `alter table` action that drops one constraint. */
export function dropKeyAction(name: string): string {
  return `drop constraint ${quoteIdent(name)}`;
}
