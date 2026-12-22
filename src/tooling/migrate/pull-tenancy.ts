/**
 * Recognizes the tenancy a database was made with, so `okm pull` can declare it again.
 *
 * `rlsTenancy({ key, type })` adds the key column to each tenant table, widens
 * its primary key, uniques, foreign keys, and indexes with it, and creates two
 * forced policies per table with fixed names and fixed predicate text. A table
 * that carries those two policies for one key column is a tenant table. A
 * database where every policy matches is recognized. Any other shape, such as
 * a key column with no policy or a policy with a different predicate, is left
 * as it is, because the text cannot be told from a hand-written setup.
 *
 * `columnTenancy`, `compositeTenancy`, and `via()` widen the same keys and write no policy.
 * They are read from the record in `okm_meta`, see `tenancy-record.ts`.
 *
 * The recognized catalog is the one the author wrote before `rewrite`: no key
 * column on a tenant table, and ordinary uniques, foreign keys, and indexes.
 * `schema({ tenancy })` adds them back.
 *
 * A primary key and a unique are the exception. Tenancy keeps a list that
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
import { readRecordedTables } from "./pull-tenancy-record.js";
import type { RecordedStep, TenancyRecord } from "./tenancy-record.js";

/** The tenancy a database was found to carry. */
export type PulledTenancy = {
  /** The function `schema({ tenancy })` calls. */
  readonly factory: "rlsTenancy" | "columnTenancy" | "compositeTenancy";
  /** SQL names of the key columns, in key order. */
  readonly keys: readonly string[];
  readonly type: "uuid" | "text" | "integer" | "bigint";
  /** Tables that carried the key. */
  readonly tenantTables: ReadonlySet<string>;
  /** Tables with no key column and no tenant policy. */
  readonly globalTables: ReadonlySet<string>;
  /** The reason each global table recorded. Empty without a record. */
  readonly globalReasons: ReadonlyMap<string, string>;
  /** The reason each `global()` view recorded. Absent without a record. */
  readonly viewReasons?: ReadonlyMap<string, string>;
  /** The path of each `via()` table. */
  readonly paths: ReadonlyMap<string, readonly RecordedStep[]>;
  /** `table.constraint` of each foreign key between tenant tables that lists the key before its last column. */
  readonly misplaced: ReadonlySet<string>;
  /** `table.index` of each index on a tenant table that does not start with the key. */
  readonly globalIndexes: ReadonlySet<string>;
  /** `table.constraint` of each one-column unique on a tenant table that leaves the key out. */
  readonly globalUniques: ReadonlySet<string>;
};

/** What {@link recognizeTenancy} found: a tenancy, or why the one it saw is not written. */
export type TenancyReading =
  | { readonly tenancy: PulledTenancy; readonly catalog: Catalog }
  | { readonly reason: string };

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
function recognizeRlsTenancy(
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
  return withoutTenancy(source, {
    factory: "rlsTenancy",
    keys: [key],
    type,
    tenantTables,
    globalTables,
    globalReasons: new Map(),
    paths: new Map(),
  });
}

function viewReasons(recorded: TenancyRecord["tenancy"] | undefined): ReadonlyMap<string, string> {
  return new Map(Object.entries(recorded?.views ?? {}));
}

/**
 * Finds the tenancy in `source` and removes what it added.
 *
 * Row-level security is read from its policies, and only the `global()` reasons from the record.
 * A database with any generated policy that is not that exact setup is left alone. Without one,
 * the record says which tables the key covers.
 *
 * @param source - Introspected catalog
 * @param record - What `okm_meta` holds, when it holds a record
 * @returns The reading, or `undefined` when nothing in the database names a tenant
 */
export function recognizeTenancy(
  source: Catalog,
  record?: TenancyRecord,
): TenancyReading | undefined {
  const recorded = record?.tenancy ?? undefined;
  const rls = recognizeRlsTenancy(source);
  if (rls !== undefined) {
    const reasons = Object.entries(recorded?.tables ?? {}).flatMap(([table, entry]) =>
      entry.kind === "global" ? [[table, entry.reason] as const] : [],
    );
    return {
      ...rls,
      tenancy: {
        ...rls.tenancy,
        globalReasons: new Map(reasons),
        viewReasons: viewReasons(recorded),
      },
    };
  }
  if (source.objects.some((object) => object.kind === "policy" && isGeneratedPolicy(object))) {
    return undefined;
  }
  if (recorded === undefined) return undefined;
  if (recorded.factory === "rlsTenancy") {
    return { reason: "the record says rlsTenancy() and its policies are not in the database" };
  }
  const found = readRecordedTables(source, recorded);
  if ("reason" in found) return found;
  return withoutTenancy(source, {
    factory: recorded.factory,
    keys: recorded.keys,
    type: recorded.type,
    viewReasons: viewReasons(recorded),
    ...found,
  });
}

/**
 * A column list as the author wrote it, before tenancy put the keys in.
 *
 * Tenancy keeps a list that already holds the keys and puts them at `end` of one that does
 * not. The keys are left out only where that would put them back, behind or ahead of other
 * columns. Anywhere else, and alone, they stay, so the written list is the one in the database.
 *
 * @param columns - Columns in the database, in order
 * @param keys - Tenant key columns, in key order
 * @param end - Where tenancy puts the keys in a list that lacks them
 * @returns The list, without the keys when `end` holds them
 */
function declared(
  columns: readonly string[],
  keys: readonly string[],
  end: "first" | "last",
): readonly string[] {
  if (columns.length <= keys.length) return columns;
  const from = end === "first" ? 0 : columns.length - keys.length;
  return keys.every((key, at) => columns[from + at] === key)
    ? columns.filter((column) => !keys.includes(column))
    : columns;
}

function withoutTenancy(
  source: Catalog,
  tenancy: Omit<PulledTenancy, "misplaced" | "globalIndexes" | "globalUniques">,
): { readonly tenancy: PulledTenancy; readonly catalog: Catalog } {
  const { keys, tenantTables } = tenancy;
  const misplaced = new Set<string>();
  const globalIndexes = new Set<string>();
  const globalUniques = new Set<string>();
  const isKey = (identity: ObjectIdentity): boolean =>
    identity.kind === "column" &&
    keys.includes(identity.name) &&
    tenantTables.has(identity.parent.name);
  const bare = (list: readonly string[]): readonly string[] =>
    list.filter((column) => !keys.includes(column));
  // `schema()` adds a unique on the primary key of a table a `via()` path ends at.
  const endpoints = new Set([...tenancy.paths.values()].map((steps) => steps.at(-1)?.parent));
  const primary = new Map<string, string>();
  for (const object of source.objects) {
    if (object.kind !== "constraint" || object.definition.constraintKind !== "primaryKey") continue;
    primary.set(object.identity.parent.name, bare(object.definition.columns).join("\0"));
  }
  const objects: CatalogObject[] = [];
  for (const object of source.objects) {
    if (isKey(object.identity)) continue;
    // The two generated policies come back with `tenancy`. A policy someone wrote stays.
    if (object.kind === "policy" && isGeneratedPolicy(object)) continue;
    const dependencies = object.dependencies.filter((edge) => !isKey(edge.target));
    if (object.kind === "constraint" && tenantTables.has(object.identity.parent.name)) {
      const table = object.identity.parent.name;
      const label = `${table}.${object.identity.name}`;
      const definition = object.definition;
      const references = definition.references;
      const kind = definition.constraintKind;
      const between = references !== undefined && tenantTables.has(references.parent.name);
      const keyless = keys.every((key) => !definition.columns.includes(key));
      if (kind === "unique" && keyless) {
        if (endpoints.has(table) && definition.columns.join("\0") === primary.get(table)) continue;
        if (definition.columns.length === 1) globalUniques.add(label);
      }
      // `table()` writes the keys last in a foreign key between tenant tables, so another place is not written.
      const tail = definition.columns.slice(-keys.length);
      if (kind === "foreignKey" && between && !keyless && tail.join("\0") !== keys.join("\0")) {
        misplaced.add(label);
      }
      const columns =
        kind === "primaryKey"
          ? declared(definition.columns, keys, "last")
          : kind === "unique"
            ? declared(definition.columns, keys, "first")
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
      // A unique index leads with every key and another index with the first.
      const needed = definition.unique ? keys : keys.slice(0, 1);
      if (!needed.every((key, at) => definition.columns[at] === key)) {
        globalIndexes.add(`${object.identity.parent.name}.${object.identity.name}`);
      }
      objects.push({
        ...object,
        dependencies,
        definition: {
          ...definition,
          columns: bare(definition.columns),
          ...(definition.elements === undefined
            ? {}
            : {
                elements: definition.elements.filter(
                  (element) => !keys.includes(element.column ?? ""),
                ),
              }),
        },
      });
      continue;
    }
    objects.push(
      dependencies.length === object.dependencies.length ? object : { ...object, dependencies },
    );
  }
  return {
    tenancy: { ...tenancy, misplaced, globalIndexes, globalUniques },
    catalog: catalog(objects),
  };
}
