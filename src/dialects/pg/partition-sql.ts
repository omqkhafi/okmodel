/**
 * SQL for a partition plan.
 *
 * A new parent uses `partition of`. A live parent uses a standalone table, a
 * validated check, and `attach partition`. Conversion does that to the existing
 * table inside one transaction, after it builds the index of each primary key or
 * `unique` the declaration changes. A key or foreign key added to a table that is already
 * partitioned is built on each partition first, then added to the parent, which adopts what the
 * partitions have. This module is not on the query path.
 */

import { fitIdentifier, identitySequenceName } from "../../contracts/catalog/identifier.js";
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
import type { TypeHome } from "../ddl.js";
import { addKeyAction, dropKeyAction, isKey, keyIndexSql, sameKey } from "./key-swap.js";
import {
  boundCheck,
  boundSql,
  childName,
  conversionCovers,
  pointsAtItself,
  relationConstraint,
} from "./partition-compile.js";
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
const SHARE_ROW = "SHARE ROW EXCLUSIVE";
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
 * Each constraint `conversionCovers` names is put on the new parent before the attach, which adopts
 * the one the first partition already has, so its stored rows are not checked again. A foreign key
 * that is new or changed is first added to the plain table `not valid` and validated while writes go
 * on. A foreign key to the table itself is dropped and added on the parent instead: Postgres cannot
 * point the old one at the parent, so the attach checks the rows.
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
 * @param typesAt - Where the managed types are
 * @param changed - Constraints of the table whose definition differs from the plain table's
 * @returns The conversion, with the attach marked blocking
 */
export function conversionStatements(
  table: TableObject,
  after: Catalog,
  before: Catalog,
  schema: string,
  attach: PartitionChild,
  others: readonly PartitionChild[],
  typesAt: TypeHome = { schema, names: new Set() },
  changed: ReadonlySet<string> = new Set(),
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
  const held = constraintsOf(before, name).filter((constraint) =>
    declared.has(constraint.identity.name),
  );
  const swaps = held.flatMap((old) => {
    const next = declared.get(old.identity.name);
    return next === undefined || !isKey(next) || sameKey(old, next) ? [] : [next];
  });
  const covered = conversionCovers(name, after, before, changed).flatMap(
    (constraint) => declared.get(constraint) ?? [],
  );
  // Gone from the plain table inside the transaction: the new parent gets the declared one.
  const dropped = held.filter((old) => {
    const next = declared.get(old.identity.name);
    return (
      next !== undefined && !isKey(next) && (changed.has(old.identity.name) || pointsAtItself(next))
    );
  });
  const unchanged = new Set(
    held.filter((old) => !dropped.includes(old)).map((constraint) => constraint.identity.name),
  );
  for (const next of covered) {
    if (next.definition.constraintKind !== "foreignKey" || pointsAtItself(next)) continue;
    if (unchanged.has(next.identity.name)) continue;
    // A key the plain table lacks goes on it first, under the name the first partition keeps.
    const own = renamed(child, next.identity.name);
    const add = createObjectSql(next, schema)?.replace(
      `add constraint ${quoteIdent(next.identity.name)}`,
      `add constraint ${quoteIdent(own)}`,
    );
    if (add === undefined) continue;
    steps.push({ sql: `${add} not valid`, kind: "add-constraint", lock: SHARE_ROW });
    steps.push({
      sql: `alter table ${qualify(schema, name)} validate constraint ${quoteIdent(own)}`,
      kind: "validate-constraint",
      lock: SHARE_UPDATE,
      transactional: false,
    });
  }
  for (const key of swaps) {
    steps.push({
      sql: conversionIndexSql(key, schema, renamed(child, key.identity.name)),
      kind: "create-index",
      lock: SHARE_UPDATE,
      transactional: false,
    });
  }
  // Before the key swaps: a foreign key to the table itself depends on a key.
  for (const constraint of dropped) {
    steps.push({
      sql: `alter table ${qualify(schema, name)} drop constraint ${quoteIdent(constraint.identity.name)}`,
      kind: "drop-constraint",
      lock: ACCESS,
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
    // A check keeps its name: the attach matches it to the parent's by name.
    if (constraint.definition.constraintKind === "check" || dropped.includes(constraint)) continue;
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
  const created = createTableSql(table, after, schema, typesAt).replace(
    qualify(schema, name),
    qualify(schema, temp),
  );
  steps.push(mark({ sql: created, kind: "create-table", lock: ACCESS }));
  // Foreign keys last: one to the table itself needs its key on the parent.
  const foreign = (constraint: ConstraintObject): number =>
    constraint.definition.constraintKind === "foreignKey" ? 1 : 0;
  for (const next of [...covered].sort((left, right) => foreign(left) - foreign(right))) {
    if (next.definition.constraintKind === "primaryKey") continue; // In `create table`.
    const written = createObjectSql(next, schema);
    if (written === undefined) continue;
    const own = qualify(schema, name);
    // A key to the table itself names it twice, and both become the new parent.
    const sql = pointsAtItself(next)
      ? written.replaceAll(own, qualify(schema, temp))
      : written.replace(own, qualify(schema, temp));
    steps.push({ sql, kind: "add-constraint", lock: ACCESS });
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
  for (const constraint of covered) {
    if (constraint.comment === undefined) continue;
    steps.push({
      sql: `comment on constraint ${quoteIdent(constraint.identity.name)} on ${qualify(schema, name)} is ${quoteLiteral(constraint.comment)}`,
      kind: "comment",
      lock: SHARE_UPDATE,
    });
  }
  return steps;
}

/**
 * A primary key, `unique`, or foreign key for a table that is already partitioned.
 *
 * PostgreSQL builds no index concurrently on a partitioned table, takes over none with
 * `using index` there, and on 15 to 17 takes no `not valid` foreign key there. So each leaf
 * partition gets the object first, then each level above it gets the plain `add constraint`,
 * which adopts what is below. A partition the declaration does not list is built by that
 * statement, under its lock. A table whose partitions another tool owns has no names to work
 * on: the parent statement does all of it, and is marked `blocking`.
 *
 * `build` is the concurrent indexes of a key, which run while an old key stands. `adopt` is
 * everything after them, and all of a foreign key.
 *
 * @param table - Declared partitioned table
 * @param constraint - Declared primary key, `unique`, or foreign key
 * @param schema - Concrete schema of the table
 * @param stage - `build` or `adopt`
 * @param swap - An old key stands during the builds, so each index takes a temporary name
 * @param held - Foreign keys that stand on a relation by themselves, as {@link relationConstraint}
 *   keys. A push that stopped left them, and the statement that adds one drops it first
 * @returns The statements. Empty for a `build` that has no index to make
 */
export function partitionConstraintStatements(
  table: TableObject,
  constraint: ConstraintObject,
  schema: string,
  stage: "build" | "adopt",
  swap: boolean,
  held?: ReadonlySet<string>,
): readonly PartitionStatement[] {
  const { name } = constraint.identity;
  const foreign = constraint.definition.constraintKind === "foreignKey";
  const written = createObjectSql(constraint, schema);
  if (written === undefined) return [];
  const { leaves, levels } = partitionLevels(table);
  // `not enforced` checks no row, and has no `not valid` form.
  const scans = constraint.definition.enforced !== false;
  const managed = leaves.length > 0 && scans;
  const parent = qualify(schema, constraint.identity.parent.name);
  const referenced = constraint.definition.references?.parent.name;
  const lock = !foreign
    ? ACCESS
    : `${SHARE_ROW} on ${parent}; ${SHARE_ROW} on ${referenced ?? "the referenced table"}`;
  const buildName = (leaf: string): string =>
    swap ? fitIdentifier(`${leaf}_${name}_okmnew`) : partName(leaf, name);
  if (stage === "build") {
    if (foreign || !managed) return [];
    return leaves.map((leaf) => ({
      sql: keyIndexSql(onPartition(constraint, leaf), schema, buildName(leaf)),
      kind: "create-index" as const,
      lock: SHARE_UPDATE,
      transactional: false,
    }));
  }
  /** The plain `add constraint` on one level, under `as`. */
  const add = (on: string, as: string): string =>
    written.replace(
      `${parent} add constraint ${quoteIdent(name)}`,
      `${qualify(schema, on)} add constraint ${quoteIdent(as)}`,
    );
  const steps: PartitionStatement[] = [];
  if (managed && foreign) {
    for (const leaf of leaves) {
      const own = partName(leaf, name);
      // Two things are on a partition before the parent has the key: what a push that stopped
      // left, and what 0.12.3 left on the first partition of a table it converted. Each goes in
      // the statement that adds the new one, so the partition keeps one foreign key.
      const drops = new Set<string>();
      if (leaf === firstPlain(table)) drops.add(renamed(leaf, name));
      if (held?.has(relationConstraint(schema, leaf, own)) === true) drops.add(own);
      const actions = [...drops].map((old) => `drop constraint if exists ${quoteIdent(old)}, `);
      const sql = add(leaf, own).replace(" add constraint ", ` ${actions.join("")}add constraint `);
      steps.push({
        sql: `${sql} not valid`,
        kind: "add-constraint",
        lock: drops.size > 0 ? ACCESS : lock,
      });
    }
    // Each is its own committed step, so no lock of the adds is held while rows are read.
    for (const leaf of leaves) {
      steps.push({
        sql: `alter table ${qualify(schema, leaf)} validate constraint ${quoteIdent(partName(leaf, name))}`,
        kind: "validate-constraint",
        lock: SHARE_UPDATE,
        transactional: false,
      });
    }
  }
  if (managed && !foreign) {
    for (const leaf of leaves) {
      const action = addKeyAction(constraint, partName(leaf, name), buildName(leaf));
      steps.push({
        sql: `alter table ${qualify(schema, leaf)} ${action}`,
        kind: "add-constraint",
        lock: ACCESS,
      });
    }
  }
  if (managed) {
    for (const level of levels) {
      steps.push({ sql: add(level, partName(level, name)), kind: "add-constraint", lock });
    }
  }
  steps.push({
    sql: written,
    kind: "add-constraint",
    lock,
    ...(!managed && scans ? { weight: "blocking" as const } : {}),
  });
  if (constraint.comment !== undefined) {
    steps.push({
      sql: `comment on constraint ${quoteIdent(name)} on ${parent} is ${quoteLiteral(constraint.comment)}`,
      kind: "comment",
      lock: SHARE_UPDATE,
    });
  }
  return steps;
}

/**
 * Leaf partitions, and the sub-partitioned tables above them, of a table OKM manages.
 *
 * OKM declares one level of sub-partitions, so every entry of `levels` is under the parent.
 */
function partitionLevels(table: TableObject): {
  readonly leaves: readonly string[];
  readonly levels: readonly string[];
} {
  const partition = table.definition.partition;
  const leaves: string[] = [];
  const levels: string[] = [];
  if (partition !== undefined && partition.ownership !== "external") {
    for (const child of partition.children ?? []) {
      const own = childName(table.identity.name, child.suffix);
      if (child.sub === undefined) {
        leaves.push(own);
        continue;
      }
      levels.push(own);
      for (const grandchild of child.sub.children ?? []) {
        leaves.push(childName(own, grandchild.suffix));
      }
    }
  }
  return { leaves, levels };
}

/**
 * Each leaf partition of a declared table, with the name a foreign key of the table takes there.
 *
 * @param table - Declared table
 * @param name - The foreign key on the parent
 * @returns Partition and name pairs. Empty for a table OKM does not manage partitions of
 */
export function partitionForeignKeyNames(
  table: TableObject,
  name: string,
): readonly (readonly [string, string])[] {
  return partitionLevels(table).leaves.map((leaf) => [leaf, partName(leaf, name)] as const);
}

/** The partition a conversion attaches the plain table as. */
function firstPlain(table: TableObject): string | undefined {
  const child = table.definition.partition?.children?.find((item) => item.sub === undefined);
  return child === undefined ? undefined : childName(table.identity.name, child.suffix);
}

/** The name of a parent's key or foreign key on one partition. Two long names stay apart. */
function partName(partition: string, name: string): string {
  return fitIdentifier(`${partition}_${name}`);
}

function onPartition(constraint: ConstraintObject, partition: string): ConstraintObject {
  const { identity } = constraint;
  return {
    ...constraint,
    identity: { ...identity, parent: { ...identity.parent, name: partition } },
  };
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

/** The index a changed key is built on before the conversion. */
function conversionIndexSql(key: ConstraintObject, schema: string, indexName: string): string {
  if (key.definition.withoutOverlaps === true) {
    const table = key.identity.parent.name;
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
  return keyIndexSql(key, schema, indexName);
}

/** One `alter table` that drops each old key and adds the declared one on its built index. */
function swapActions(keys: readonly ConstraintObject[], child: string): string {
  const drops = keys.map((key) => dropKeyAction(key.identity.name));
  const adds = keys.map((key) => {
    const name = renamed(child, key.identity.name);
    return addKeyAction(key, name, name);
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
