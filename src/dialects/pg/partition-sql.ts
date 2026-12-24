/**
 * SQL for a partition plan.
 *
 * A new parent uses `partition of`. A live parent uses a standalone table, a
 * validated check, and `attach partition`. Conversion does that to the existing
 * table inside one transaction, after it builds the index of each primary key or
 * `unique` the declaration changes. This module is not on the query path.
 */

import { identitySequenceName } from "../../contracts/catalog/identifier.js";
import { OkmError } from "../../contracts/error.js";
import type {
  Catalog,
  ColumnObject,
  ConstraintObject,
  IndexObject,
  PartitionChild,
  TableObject,
  TablePartition,
} from "../../contracts/catalog/types.js";
import type { StepKind } from "../step-class.js";
import {
  createIndexSql,
  createObjectSql,
  createTableSql,
  partitionByClause,
  policyCreatePlan,
  qualify,
} from "./ddl.js";
import { boundCheck, boundSql, childName } from "./partition-compile.js";
import { quoteLiteral, quoteIdent } from "./quote.js";

/** One statement the lowering turns into a plan step. */
export type PartitionStatement = {
  readonly sql: string;
  readonly kind: StepKind;
  readonly lock: string;
  readonly transactional?: boolean;
  readonly weight?: "blocking";
};

const ACCESS = "ACCESS EXCLUSIVE";
const SHARE_UPDATE = "SHARE UPDATE EXCLUSIVE";
const CHECK = "okm_partition_bound";

/**
 * `partition of` statements for a parent this plan is creating.
 *
 * The parent is not live, so `partition of` does not take a lock anyone else holds.
 *
 * @param table - Parent being created
 * @param catalog - Catalog that holds its columns
 * @param schema - Concrete schema
 * @returns One statement per child. Empty when another tool owns the children
 */
export function newChildStatements(
  table: TableObject,
  catalog: Catalog,
  schema: string,
): readonly PartitionStatement[] {
  const partition = table.definition.partition;
  if (partition === undefined || partition.ownership === "external") return [];
  const types = keyTypes(table, catalog);
  const parent = qualify(schema, table.identity.name);
  const steps: PartitionStatement[] = [];
  for (const child of partition.children ?? []) {
    const name = childName(table.identity.name, child.suffix);
    const tail = child.sub === undefined ? "" : partitionByClause(child.sub);
    steps.push({
      sql: `create table ${qualify(schema, name)} partition of ${parent} ${boundSql(child.bound, types)}${tail}`,
      kind: "create-table",
      lock: ACCESS,
    });
    steps.push(...grandchildStatements(table, catalog, schema, table.identity.name, child));
  }
  return steps;
}

/** `partition of` for each grandchild of a sub-partitioned child, whose table exists. */
function grandchildStatements(
  table: TableObject,
  catalog: Catalog,
  schema: string,
  parentName: string,
  child: PartitionChild,
): readonly PartitionStatement[] {
  if (child.sub === undefined) return [];
  const name = childName(parentName, child.suffix);
  const types = keyTypes(table, catalog, child.sub);
  return (child.sub.children ?? []).map((grandchild) => ({
    sql: `create table ${qualify(schema, childName(name, grandchild.suffix))} partition of ${qualify(schema, name)} ${boundSql(grandchild.bound, types)}`,
    kind: "create-table" as const,
    lock: ACCESS,
  }));
}

/**
 * Standalone table, check, and attach for children of a parent that already exists.
 *
 * A child that is sub-partitioned is created with its `partition by`, gets its grandchildren as
 * `partition of`, and is attached last. It is new and empty, so it takes no check. `inside` adds
 * grandchildren to a sub-partitioned child that is already there, the same way as a child of the
 * parent.
 *
 * @param table - Live partitioned parent
 * @param catalog - Catalog that holds its columns
 * @param schema - Concrete schema
 * @param children - Children the declaration has and the database does not
 * @param inside - Grandchildren the declaration adds to children that exist
 * @returns Statements in apply order
 */
export function liveAttachStatements(
  table: TableObject,
  catalog: Catalog,
  schema: string,
  children: readonly PartitionChild[],
  inside: readonly {
    readonly child: PartitionChild;
    readonly missing: readonly PartitionChild[];
  }[] = [],
): readonly PartitionStatement[] {
  const partition = table.definition.partition;
  if (partition === undefined) return [];
  const steps = [...attachInto(table, catalog, schema, table.identity.name, partition, children)];
  for (const { child, missing } of inside) {
    if (child.sub === undefined) continue;
    steps.push(
      ...attachInto(
        table,
        catalog,
        schema,
        childName(table.identity.name, child.suffix),
        child.sub,
        missing,
      ),
    );
  }
  return steps;
}

/** Creates each child as a standalone table, checks it, and attaches it to `parentName`. */
function attachInto(
  table: TableObject,
  catalog: Catalog,
  schema: string,
  parentName: string,
  partition: TablePartition,
  children: readonly PartitionChild[],
): readonly PartitionStatement[] {
  const parent = qualify(schema, parentName);
  const relation = regclass(schema, parentName);
  const types = keyTypes(table, catalog, partition);
  const steps: PartitionStatement[] = [];
  for (const child of children) {
    const name = childName(parentName, child.suffix);
    const qualified = qualify(schema, name);
    const tail = child.sub === undefined ? "" : partitionByClause(child.sub);
    steps.push({
      sql: `create table ${qualified} (like ${parent} including defaults including constraints including indexes excluding identity)${tail}`,
      kind: "create-table",
      lock: ACCESS,
    });
    const grandchildren = grandchildStatements(table, catalog, schema, parentName, child);
    steps.push(...grandchildren);
    const check =
      child.sub === undefined
        ? boundCheck(partition.columns, types, child.bound, relation)
        : "true";
    if (check !== "true") {
      steps.push({
        sql: `alter table ${qualified} add constraint ${quoteIdent(CHECK)} check (${check}) not valid`,
        kind: "add-constraint",
        lock: SHARE_UPDATE,
      });
      steps.push({
        sql: `alter table ${qualified} validate constraint ${quoteIdent(CHECK)}`,
        kind: "validate-constraint",
        lock: SHARE_UPDATE,
      });
    }
    steps.push({
      sql: `alter table ${parent} attach partition ${qualified} ${boundSql(child.bound, types)}`,
      kind: "attach-partition",
      lock: SHARE_UPDATE,
    });
    if (check !== "true") {
      steps.push({
        sql: `alter table ${qualified} drop constraint ${quoteIdent(CHECK)}`,
        kind: "drop-constraint",
        lock: SHARE_UPDATE,
      });
    }
  }
  return steps;
}

/**
 * Converts a plain table into the first declared partition.
 *
 * A primary key or `unique` the declaration keeps is renamed and stays on the
 * table that becomes that partition. One it changes gets its index built
 * concurrently first, then replaces the old key, so the attach adopts it.
 *
 * The first transactional statement after the index builds that creates the
 * parent carries a marker the apply runner counts. Rows outside that partition
 * refuse with OKM1932 and take no lock.
 *
 * @param table - Declared partitioned table
 * @param after - Catalog the declaration compiled
 * @param before - Catalog read from the plain table
 * @param schema - Concrete schema
 * @param attach - Child the existing rows must fit
 * @param others - Children created empty on the new parent
 * @returns The conversion, with the attach marked blocking
 */
export function conversionStatements(
  table: TableObject,
  after: Catalog,
  before: Catalog,
  schema: string,
  attach: PartitionChild,
  others: readonly PartitionChild[],
): readonly PartitionStatement[] {
  const name = table.identity.name;
  const temp = tempName(name);
  const child = childName(name, attach.suffix);
  const types = keyTypes(table, after);
  const columns = table.definition.partition?.columns ?? [];
  const check = boundCheck(columns, types, attach.bound, regclass(schema, temp));
  const outside =
    attach.bound.kind === "default"
      ? "false"
      : attach.bound.kind === "hash"
        ? "true"
        : `not (${check})`;
  const marker = `/* okm-partition-rows ${qualify(schema, name)} | ${outside} */ `;
  const steps: PartitionStatement[] = [];
  let marked = false;
  const mark = (statement: PartitionStatement): PartitionStatement => {
    if (marked) return statement;
    marked = true;
    return { ...statement, sql: `${marker}${statement.sql}` };
  };
  const declared = new Map(
    constraintsOf(after, name).map((constraint) => [constraint.identity.name, constraint]),
  );
  const held = constraintsOf(before, name).filter(
    (constraint) =>
      constraint.definition.constraintKind !== "check" && declared.has(constraint.identity.name),
  );
  const swaps = held.flatMap((old) => {
    const next = declared.get(old.identity.name);
    return next === undefined || !isKey(next) || sameKey(old, next) ? [] : [next];
  });
  for (const key of swaps) {
    steps.push({
      sql: keyIndexSql(key, schema, renamed(child, key.identity.name)),
      kind: "create-index",
      lock: SHARE_UPDATE,
      transactional: false,
    });
  }
  for (const index of indexesOf(before, name)) {
    steps.push({
      sql: `alter index ${qualify(schema, index.identity.name)} rename to ${quoteIdent(renamed(child, index.identity.name))}`,
      kind: "rename-index",
      lock: SHARE_UPDATE,
    });
  }
  for (const constraint of held) {
    if (swaps.some((key) => key.identity.name === constraint.identity.name)) continue;
    steps.push({
      sql: `alter table ${qualify(schema, name)} rename constraint ${quoteIdent(constraint.identity.name)} to ${quoteIdent(renamed(child, constraint.identity.name))}`,
      kind: "rename-constraint",
      lock: ACCESS,
    });
  }
  if (swaps.length > 0) {
    steps.push({
      sql: `alter table ${qualify(schema, name)} ${swapActions(swaps, child)}`,
      kind: "add-constraint",
      lock: ACCESS,
    });
  }
  for (const column of identityColumns(before, name)) {
    steps.push({
      sql: `alter table ${qualify(schema, name)} alter column ${quoteIdent(column.identity.name)} drop identity`,
      kind: "drop-identity",
      lock: ACCESS,
    });
  }
  const created = createTableSql(table, after, schema).replace(
    qualify(schema, name),
    qualify(schema, temp),
  );
  steps.push(mark({ sql: created, kind: "create-table", lock: ACCESS }));
  // The primary key is in `create table`. A unique constraint the plan creates is its own step.
  for (const constraint of held) {
    const next = declared.get(constraint.identity.name);
    if (next?.definition.constraintKind !== "unique") continue;
    const sql = createObjectSql(next, schema)?.replace(
      qualify(schema, name),
      qualify(schema, temp),
    );
    if (sql !== undefined) steps.push({ sql, kind: "add-constraint", lock: ACCESS });
  }
  for (const index of indexesOf(before, name)) {
    const sql = createIndexSql(index, schema)
      .replace(qualify(schema, name), qualify(schema, temp))
      .replace(` on ${qualify(schema, temp)}`, ` on only ${qualify(schema, temp)}`);
    steps.push({ sql, kind: "create-index", lock: SHARE_UPDATE });
  }
  const attached = qualify(schema, name);
  if (check !== "true") {
    steps.push({
      sql: `alter table ${attached} add constraint ${quoteIdent(CHECK)} check (${check}) not valid`,
      kind: "add-constraint",
      lock: SHARE_UPDATE,
    });
    steps.push({
      sql: `alter table ${attached} validate constraint ${quoteIdent(CHECK)}`,
      kind: "validate-constraint",
      lock: SHARE_UPDATE,
    });
  }
  steps.push({
    sql: `alter table ${qualify(schema, temp)} attach partition ${attached} ${boundSql(attach.bound, types)}`,
    kind: "attach-partition",
    lock: ACCESS,
    weight: "blocking",
  });
  for (const other of others) {
    steps.push({
      sql: `create table ${qualify(schema, childName(name, other.suffix))} partition of ${qualify(schema, temp)} ${boundSql(other.bound, types)}${other.sub === undefined ? "" : partitionByClause(other.sub)}`,
      kind: "create-table",
      lock: ACCESS,
    });
    steps.push(...grandchildStatements(table, after, schema, name, other));
  }
  steps.push({
    sql: `alter table ${attached} rename to ${quoteIdent(child)}`,
    kind: "rename-table",
    lock: ACCESS,
  });
  steps.push({
    sql: `alter table ${qualify(schema, temp)} rename to ${quoteIdent(name)}`,
    kind: "rename-table",
    lock: ACCESS,
  });
  for (const column of identityColumns(after, name)) {
    const born = identitySequenceName(temp, column.identity.name);
    const want = identitySequenceName(name, column.identity.name);
    steps.push({
      sql: `alter sequence ${qualify(schema, born)} rename to ${quoteIdent(want)}`,
      kind: "rename-sequence",
      lock: ACCESS,
    });
    const qualified = qualify(schema, want);
    const max = `(select max(${quoteIdent(column.identity.name)}) from ${qualify(schema, name)})`;
    steps.push({
      sql: `select setval(${quoteLiteral(qualified)}, coalesce(${max}, 1), ${max} is not null)`,
      kind: "alter-sequence",
      lock: "ACCESS SHARE",
    });
  }
  if (check !== "true") {
    steps.push({
      sql: `alter table ${qualify(schema, child)} drop constraint ${quoteIdent(CHECK)}`,
      kind: "drop-constraint",
      lock: SHARE_UPDATE,
    });
  }
  steps.push(...moveDependents(before, schema, name, child));
  return steps;
}

/**
 * `create index on only` plus one concurrent index per child, then attach.
 *
 * @param index - Parent index
 * @param schema - Concrete schema
 * @param children - Child table names
 * @returns The parent index, then each child index and its attach
 */
export function partitionedIndexStatements(
  index: IndexObject,
  schema: string,
  children: readonly string[],
): readonly PartitionStatement[] {
  const parentSql = createIndexSql(index, schema).replace(
    ` on ${qualify(schema, index.identity.parent.name)}`,
    ` on only ${qualify(schema, index.identity.parent.name)}`,
  );
  const steps: PartitionStatement[] = [
    { sql: parentSql, kind: "create-index", lock: SHARE_UPDATE },
  ];
  for (const child of children) {
    const indexName = renamed(child, index.identity.name);
    const sql = createIndexSql(index, schema)
      .replace(quoteIdent(index.identity.name), quoteIdent(indexName))
      .replace(qualify(schema, index.identity.parent.name), qualify(schema, child))
      .replace(/^create unique index /i, "create unique index concurrently ")
      .replace(/^create index /i, "create index concurrently ");
    steps.push({
      sql,
      kind: "create-index",
      lock: SHARE_UPDATE,
      transactional: false,
    });
    steps.push({
      sql: `alter index ${qualify(schema, index.identity.name)} attach partition ${qualify(schema, indexName)}`,
      kind: "attach-partition",
      lock: SHARE_UPDATE,
    });
  }
  return steps;
}

function moveDependents(
  before: Catalog,
  schema: string,
  parent: string,
  child: string,
): readonly PartitionStatement[] {
  const steps: PartitionStatement[] = [];
  const table = before.objects.find(
    (object): object is TableObject => object.kind === "table" && object.identity.name === parent,
  );
  if (table?.definition.rowSecurity?.enable === true) {
    steps.push({
      sql: `alter table ${qualify(schema, parent)} enable row level security`,
      kind: "enable-rls",
      lock: SHARE_UPDATE,
    });
    if (table.definition.rowSecurity.force) {
      steps.push({
        sql: `alter table ${qualify(schema, parent)} force row level security`,
        kind: "enable-rls",
        lock: SHARE_UPDATE,
      });
    }
    steps.push({
      sql: `alter table ${qualify(schema, child)} disable row level security`,
      kind: "disable-rls",
      lock: SHARE_UPDATE,
    });
  }
  if (table?.comment !== undefined) {
    steps.push({
      sql: `comment on table ${qualify(schema, parent)} is ${quoteLiteral(table.comment)}`,
      kind: "comment",
      lock: SHARE_UPDATE,
    });
  }
  for (const object of before.objects) {
    if (
      object.kind === "column" &&
      object.identity.parent.name === parent &&
      object.comment !== undefined
    ) {
      steps.push({
        sql: `comment on column ${qualify(schema, parent)}.${quoteIdent(object.identity.name)} is ${quoteLiteral(object.comment)}`,
        kind: "comment",
        lock: SHARE_UPDATE,
      });
    }
    if (object.kind === "policy" && object.identity.parent.name === parent) {
      for (const planned of policyCreatePlan(object, schema)) {
        steps.push({ sql: planned.sql, kind: planned.kind, lock: SHARE_UPDATE });
      }
      steps.push({
        sql: `drop policy ${quoteIdent(object.identity.name)} on ${qualify(schema, child)}`,
        kind: "drop-policy",
        lock: SHARE_UPDATE,
      });
    }
    if (object.kind === "trigger" && object.identity.parent.name === parent) {
      const sql = createObjectSql(object, schema);
      if (sql !== undefined) steps.push({ sql, kind: "create-trigger", lock: SHARE_UPDATE });
      steps.push({
        sql: `drop trigger ${quoteIdent(object.identity.name)} on ${qualify(schema, child)}`,
        kind: "drop-trigger",
        lock: SHARE_UPDATE,
      });
    }
  }
  return steps;
}

function isKey(constraint: ConstraintObject): boolean {
  const kind = constraint.definition.constraintKind;
  return kind === "primaryKey" || kind === "unique";
}

/** Whether the index of the old key still is the index of the declared one. */
function sameKey(old: ConstraintObject, next: ConstraintObject): boolean {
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

/** The concurrent unique index a changed key takes over with `using index`. */
function keyIndexSql(key: ConstraintObject, schema: string, indexName: string): string {
  const { definition } = key;
  const table = key.identity.parent.name;
  if (definition.withoutOverlaps === true) {
    throw new OkmError(
      "OKM1932",
      `Constraint ${key.identity.name} on ${table} is WITHOUT OVERLAPS and changes in this conversion. PostgreSQL cannot build its index before the conversion.`,
      {
        kind: "invalid",
        fix: {
          summary:
            "Keep that constraint as it is, or create a new partitioned table and copy the rows.",
        },
      },
    );
  }
  const columns = definition.columns.map((column) => quoteIdent(column)).join(", ");
  const nulls = definition.nullsNotDistinct ? " nulls not distinct" : "";
  return `create unique index concurrently ${quoteIdent(indexName)} on ${qualify(schema, table)} (${columns})${nulls}`;
}

/** One `alter table` that drops each old key and adds the declared one on its built index. */
function swapActions(keys: readonly ConstraintObject[], child: string): string {
  const drops = keys.map((key) => `drop constraint ${quoteIdent(key.identity.name)}`);
  const adds = keys.map((key) => {
    const { definition, identity } = key;
    const indexName = quoteIdent(renamed(child, identity.name));
    const kind = definition.constraintKind === "primaryKey" ? "primary key" : "unique";
    const defer = definition.deferrable ? ` deferrable initially ${definition.initially}` : "";
    return `add constraint ${indexName} ${kind} using index ${indexName}${defer}`;
  });
  return [...drops, ...adds].join(", ");
}

function keyTypes(
  table: TableObject,
  catalog: Catalog,
  partition: TablePartition | undefined = table.definition.partition,
): readonly string[] {
  const names = partition?.columns ?? [];
  return names.map((name) => {
    const column = catalog.objects.find(
      (object): object is ColumnObject =>
        object.kind === "column" &&
        object.identity.parent.name === table.identity.name &&
        object.identity.name === name,
    );
    return column?.definition.dataType ?? "text";
  });
}

function indexesOf(catalog: Catalog, table: string): readonly IndexObject[] {
  return catalog.objects.filter(
    (object): object is IndexObject =>
      object.kind === "index" && object.identity.parent.name === table,
  );
}

function constraintsOf(catalog: Catalog, table: string): readonly ConstraintObject[] {
  return catalog.objects.filter(
    (object): object is ConstraintObject =>
      object.kind === "constraint" && object.identity.parent.name === table,
  );
}

function identityColumns(catalog: Catalog, table: string): readonly ColumnObject[] {
  return catalog.objects.filter(
    (object): object is ColumnObject =>
      object.kind === "column" &&
      object.identity.parent.name === table &&
      object.definition.identity !== undefined,
  );
}

function regclass(schema: string, table: string): string {
  return `${quoteLiteral(`${quoteIdent(schema)}.${quoteIdent(table)}`)}::regclass`;
}

function tempName(table: string): string {
  const name = `${table.slice(0, 54)}__okm_p`;
  return name.length > 63 ? name.slice(0, 63) : name;
}

function renamed(prefix: string, name: string): string {
  const joined = `${prefix}_${name}`;
  return joined.length > 63 ? joined.slice(0, 63) : joined;
}
