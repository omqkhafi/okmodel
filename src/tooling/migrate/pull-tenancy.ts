/**
 * Recognizes the tenancy `rlsTenancy()` writes, so `okm pull` can declare it again.
 *
 * `rlsTenancy({ key, type })` adds the key column to each tenant table, widens
 * its primary key, uniques, foreign keys, and indexes with it, and creates two
 * forced policies per table with fixed names and fixed predicate text. A table
 * that carries those two policies for one key column is a tenant table. A
 * database where every policy matches is recognized. Any other shape, such as
 * a key column with no policy or a policy with a different predicate, is left
 * as it is, because the text cannot be told from a hand-written setup.
 *
 * The recognized catalog is the one the author wrote before `rewrite`: no key
 * column on a tenant table, and ordinary uniques, foreign keys, and indexes.
 * `schema({ tenancy })` adds them back.
 *
 * A primary key and a unique are the exception. `rlsTenancy` keeps a list that
 * already holds the key and adds the key to one that lacks it, last in a primary
 * key and first in a unique. Where the key sits at that end behind other columns,
 * it is left out and the tenancy puts it back. Anywhere else, and alone, it stays in
 * the list, so pull writes `primaryKey: ["id", "orgId", "region"]` and the tenancy
 * changes nothing. A foreign key cannot keep it, because the catalog has no column
 * to point at, so one that lists the key before its last column is `misplaced`.
 */

import { isGeneratedPolicy } from "../../contracts/catalog/policy.js";
import {
  tenantPolicyExpression,
  unscopedPolicyExpression,
} from "../../contracts/catalog/policy.js";
import { catalog } from "../../contracts/catalog/build.js";
import type {
  Catalog,
  CatalogObject,
  ColumnObject,
  ObjectIdentity,
  PolicyObject,
} from "../../contracts/catalog/types.js";

/** The tenancy a database was found to carry. */
export type PulledTenancy = {
  /** SQL name of the key column. */
  readonly key: string;
  readonly type: "uuid" | "text" | "integer" | "bigint";
  /** Tables that carried the key. */
  readonly tenantTables: ReadonlySet<string>;
  /** Tables with no key column and no tenant policy. */
  readonly globalTables: ReadonlySet<string>;
  /** `table.constraint` of each foreign key between tenant tables that lists the key before its last column. */
  readonly misplaced: ReadonlySet<string>;
};

const TYPES: Readonly<Record<string, PulledTenancy["type"]>> = {
  uuid: "uuid",
  text: "text",
  integer: "integer",
  bigint: "bigint",
};

/**
 * Finds the `rlsTenancy()` tenancy in `source` and removes what it added.
 *
 * @param source - Introspected catalog
 * @returns The tenancy and the catalog without its additions, or `undefined`
 */
export function recognizeRlsTenancy(
  source: Catalog,
): { readonly tenancy: PulledTenancy; readonly catalog: Catalog } | undefined {
  const policies = new Map<string, PolicyObject[]>();
  for (const object of source.objects) {
    if (object.kind !== "policy" || !isGeneratedPolicy(object)) continue;
    const list = policies.get(object.identity.parent.name) ?? [];
    list.push(object);
    policies.set(object.identity.parent.name, list);
  }
  if (policies.size === 0) return undefined;
  const columns = new Map<string, ColumnObject[]>();
  const tables: string[] = [];
  for (const object of source.objects) {
    if (object.kind === "table") tables.push(object.identity.name);
    if (object.kind !== "column") continue;
    const list = columns.get(object.identity.parent.name) ?? [];
    list.push(object);
    columns.set(object.identity.parent.name, list);
  }
  let key: string | undefined;
  let dataType: string | undefined;
  const tenantTables = new Set<string>();
  for (const [table, found] of policies) {
    const own = found.find((policy) => policy.identity.name === `${table}_tenant`);
    const scoped = found.find((policy) => policy.identity.name === `${table}_unscoped_select`);
    if (found.length !== 2 || own === undefined || scoped === undefined) return undefined;
    if (!own.definition.force || !scoped.definition.force) return undefined;
    if (own.definition.command !== "all" || scoped.definition.command !== "select")
      return undefined;
    if (scoped.definition.expression !== unscopedPolicyExpression()) return undefined;
    const column = (columns.get(table) ?? []).find(
      (item) =>
        !item.definition.nullable &&
        tenantPolicyExpression(item.identity.name, item.definition.dataType) ===
          own.definition.expression,
    );
    if (column === undefined) return undefined;
    const sameCheck =
      own.definition.check === undefined || own.definition.check === own.definition.expression;
    if (!sameCheck) return undefined;
    if (
      key !== undefined &&
      (key !== column.identity.name || dataType !== column.definition.dataType)
    ) {
      return undefined;
    }
    key = column.identity.name;
    dataType = column.definition.dataType;
    tenantTables.add(table);
  }
  const type = dataType === undefined ? undefined : TYPES[dataType];
  if (key === undefined || type === undefined) return undefined;
  // A key column on a table with no policy is a setup this cannot read back.
  const globalTables = new Set<string>();
  for (const table of tables) {
    if (tenantTables.has(table)) continue;
    if ((columns.get(table) ?? []).some((column) => column.identity.name === key)) return undefined;
    globalTables.add(table);
  }
  const misplaced = new Set<string>();
  const bare = withoutTenancy(source, key, tenantTables, misplaced);
  return { tenancy: { key, type, tenantTables, globalTables, misplaced }, catalog: bare };
}

/**
 * A column list as the author wrote it, before `rlsTenancy` put the key in.
 *
 * `rlsTenancy` keeps a list that already holds the key and puts the key at `end` of one that does
 * not. The key is left out only where that would put it back, behind or ahead of other columns.
 * Anywhere else, and alone, it stays, so the written list is the one in the database.
 *
 * @param columns - Columns in the database, in order
 * @param key - Tenant key column
 * @param end - Where `rlsTenancy` puts the key in a list that lacks it
 * @returns The list, without the key when `end` holds it
 */
function declared(
  columns: readonly string[],
  key: string,
  end: "first" | "last",
): readonly string[] {
  const at = columns.indexOf(key);
  const home = end === "first" ? 0 : columns.length - 1;
  return at === home && columns.length > 1 ? columns.filter((column) => column !== key) : columns;
}

function withoutTenancy(
  source: Catalog,
  key: string,
  tenantTables: ReadonlySet<string>,
  misplaced: Set<string>,
): Catalog {
  const isKey = (identity: ObjectIdentity): boolean =>
    identity.kind === "column" && identity.name === key && tenantTables.has(identity.parent.name);
  const bare = (list: readonly string[]): readonly string[] =>
    list.filter((column) => column !== key);
  const objects: CatalogObject[] = [];
  for (const object of source.objects) {
    if (isKey(object.identity)) continue;
    // The two generated policies come back with `tenancy`. A policy someone wrote stays.
    if (object.kind === "policy" && isGeneratedPolicy(object)) continue;
    const dependencies = object.dependencies.filter((edge) => !isKey(edge.target));
    if (object.kind === "constraint" && tenantTables.has(object.identity.parent.name)) {
      const definition = object.definition;
      const references = definition.references;
      const kind = definition.constraintKind;
      const between = references !== undefined && tenantTables.has(references.parent.name);
      const at = definition.columns.indexOf(key);
      // `table()` writes the key last in a foreign key between tenant tables, so another place is not written.
      if (kind === "foreignKey" && between && at >= 0 && at < definition.columns.length - 1) {
        misplaced.add(`${object.identity.parent.name}.${object.identity.name}`);
      }
      const columns =
        kind === "primaryKey"
          ? declared(definition.columns, key, "last")
          : kind === "unique"
            ? declared(definition.columns, key, "first")
            : bare(definition.columns);
      objects.push({
        ...object,
        dependencies,
        definition: {
          ...definition,
          columns,
          ...(kind === "unique" ? { nameKey: columns.join("_") } : {}),
          ...(references === undefined
            ? {}
            : {
                references: {
                  ...references,
                  columns: between ? bare(references.columns) : references.columns,
                },
              }),
        },
      });
      continue;
    }
    if (object.kind === "index" && tenantTables.has(object.identity.parent.name)) {
      const definition = object.definition;
      objects.push({
        ...object,
        dependencies,
        definition: {
          ...definition,
          columns: bare(definition.columns),
          ...(definition.elements === undefined
            ? {}
            : { elements: definition.elements.filter((element) => element.column !== key) }),
        },
      });
      continue;
    }
    objects.push(
      dependencies.length === object.dependencies.length ? object : { ...object, dependencies },
    );
  }
  return catalog(objects);
}
