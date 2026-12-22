/**
 * Turns the recorded tenancy into the one `okm pull` writes, checked against the tables it read.
 *
 * Where the two disagree the tenancy is not written at all and the reason is reported: a partly
 * guessed tenancy could leave a table readable by every tenant.
 */

import type { Catalog, ColumnObject, ConstraintObject } from "../../contracts/catalog/types.js";
import { isManagedFeedTable } from "../../dialects/pg/watch-feed-ddl.js";
import type { RecordedStep, TenancyRecord } from "./tenancy-record.js";

/** What the record and the tables agree the tenancy is. */
export type RecordedReading = {
  readonly tenantTables: ReadonlySet<string>;
  readonly globalTables: ReadonlySet<string>;
  /** The reason each recorded `global()` table gave. */
  readonly globalReasons: ReadonlyMap<string, string>;
  /** The path of each `via()` table. */
  readonly paths: ReadonlyMap<string, readonly RecordedStep[]>;
};

/** What a pulled table says when the record does not name it and it has no key. */
export const UNRECORDED_REASON = "pulled: the table is not in the tenancy record";

/**
 * Reads the recorded tables that are in `source`.
 *
 * A table the record does not name, made outside OKModel, is a tenant table when it carries the
 * keys and `global()` when it does not.
 *
 * @param source - Introspected catalog
 * @param record - The stored tenancy
 * @returns The reading, or why the tenancy is not written
 */
export function readRecordedTables(
  source: Catalog,
  record: NonNullable<TenancyRecord["tenancy"]>,
): RecordedReading | { readonly reason: string } {
  const { keys, type } = record;
  const columns = new Map<string, Map<string, ColumnObject>>();
  const constraints = new Map<string, ConstraintObject[]>();
  const tables: string[] = [];
  for (const object of source.objects) {
    if (object.kind === "table" && !isManagedFeedTable(object.identity.name)) {
      tables.push(object.identity.name);
    }
    if (object.kind === "column") {
      const list = columns.get(object.identity.parent.name) ?? new Map<string, ColumnObject>();
      list.set(object.identity.name, object);
      columns.set(object.identity.parent.name, list);
    }
    if (object.kind === "constraint") {
      const list = constraints.get(object.identity.parent.name) ?? [];
      list.push(object);
      constraints.set(object.identity.parent.name, list);
    }
  }
  const carries = (table: string): boolean => {
    const held = keys.every((key) => {
      const definition = columns.get(table)?.get(key)?.definition;
      return definition !== undefined && !definition.nullable && definition.dataType === type;
    });
    const primary = constraints
      .get(table)
      ?.find((item) => item.definition.constraintKind === "primaryKey");
    return (
      held &&
      (primary === undefined || keys.every((key) => primary.definition.columns.includes(key)))
    );
  };

  const tenantTables = new Set<string>();
  const globalTables = new Set<string>();
  const globalReasons = new Map<string, string>();
  const paths = new Map<string, readonly RecordedStep[]>();
  for (const table of tables) {
    const recorded = Object.hasOwn(record.tables, table) ? record.tables[table] : undefined;
    if (recorded === undefined) {
      if (carries(table)) tenantTables.add(table);
      else {
        globalTables.add(table);
        globalReasons.set(table, UNRECORDED_REASON);
      }
    } else if (recorded.kind === "tenant") {
      if (!carries(table)) {
        return { reason: `${table} is recorded as a tenant table and does not carry the key` };
      }
      tenantTables.add(table);
    } else if (recorded.kind === "global") {
      globalTables.add(table);
      globalReasons.set(table, recorded.reason);
    } else paths.set(table, recorded.steps);
  }
  for (const [table, steps] of paths) {
    const end = steps.at(-1)?.parent;
    if (end === undefined || !tenantTables.has(end)) {
      return { reason: `the path of ${table} does not end at a table that carries the key` };
    }
    for (const step of steps) {
      if (columns.get(step.child)?.has(step.local) !== true || !tables.includes(step.parent)) {
        return {
          reason: `the path of ${table} uses ${step.child}.${step.local} to ${step.parent}, which pull did not read`,
        };
      }
    }
  }
  for (const table of globalTables) {
    const references = (constraints.get(table) ?? []).find(
      (item) =>
        item.definition.references !== undefined &&
        tenantTables.has(item.definition.references.parent.name),
    );
    if (references !== undefined) {
      return { reason: `${table} is not scoped and references a tenant table` };
    }
  }
  return { tenantTables, globalTables, globalReasons, paths };
}
