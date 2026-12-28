/**
 * Partition rules held on a table and compiled with the catalog.
 *
 * `schema()` stores the author's option. This module runs on the first catalog
 * read, on plan, and on `okm partitions`. A featureless query does not import it.
 */

import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import type { PartitionFeature } from "../../contracts/feature.js";
import { isExpr, nodeOf } from "./expr/brand.js";
import type { Node } from "./expr/node.js";
import { printIndexText } from "./index-print.js";
import { isEscapeString, literalEnd, takeQuoted } from "../sql-scan.js";
import { quoteLiteral } from "./quote.js";
import type {
  Catalog,
  ConstraintObject,
  CatalogObject,
  ObjectIdentity,
  TablePartition,
} from "../../contracts/catalog/types.js";
import type {
  PartitionBound,
  PartitionChild,
  PartitionEndpoint,
  PartitionEndpointValue,
  PartitionMethod,
  PartitionRule,
} from "../../contracts/catalog/types.js";

/** Lower open end of a range bound. Frozen, and compared by identity. */
export const MINVALUE = Object.freeze({ "~bound": "MINVALUE" as const });

/** Upper open end of a range bound. Frozen, and compared by identity. */
export const MAXVALUE = Object.freeze({ "~bound": "MAXVALUE" as const });

type ZoneSpan = {
  readonly years?: number;
  readonly months?: number;
  readonly weeks?: number;
  readonly days?: number;
};

type ZoneInstant = {
  readonly epochMilliseconds: number;
  toZonedDateTimeISO(zone: string): ZoneZoned;
};

type ZoneZoned = {
  toInstant(): ZoneInstant;
  toPlainDate(): ZoneDate;
  toPlainDateTime(): {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
    readonly second: number;
  };
  subtract(span: ZoneSpan): ZoneZoned;
};

type ZoneDate = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly dayOfWeek: number;
  add(duration: ZoneSpan): ZoneDate;
  subtract(duration: ZoneSpan): ZoneDate;
  since(other: ZoneDate, options: { readonly largestUnit: "days" }): { readonly days: number };
  toPlainDateTime(): { toZonedDateTime(zone: string): { toInstant(): ZoneInstant } };
  toString(): string;
};

type ZoneApi = {
  readonly Now: { instant(): ZoneInstant };
  readonly Instant: {
    from(text: string): ZoneInstant;
    compare(left: ZoneInstant, right: ZoneInstant): number;
  };
  readonly PlainDate: {
    from(
      value: string | { readonly year: number; readonly month: number; readonly day: number },
    ): ZoneDate;
    compare(left: ZoneDate, right: ZoneDate): number;
  };
  readonly PlainDateTime: {
    from(text: string): { toZonedDateTime(zone: string): { toInstant(): ZoneInstant } };
  };
};

function zones(): ZoneApi {
  // The shipped Temporal names are a namespace of empty interfaces. Reading
  // the value through that name is TS2708 when a consumer typechecks this file.
  const host = globalThis as unknown as {
    readonly Temporal?: ZoneApi;
    readonly process?: { readonly version?: string };
  };
  const temporal = host.Temporal;
  if (temporal === undefined) {
    const node = host.process?.version;
    throw new OkmError(
      "OKM1932",
      `A timestamptz partition needs Temporal, and this runtime${node === undefined ? "" : ` (Node ${node})`} has none.`,
      {
        fix: {
          summary:
            "Use Node 26 or newer, or Bun 1.4 or newer. On Node 22 or 24, assign temporal-polyfill to globalThis.Temporal before the schema loads, at the top of okmodel.config.ts.",
        },
      },
    );
  }
  return temporal;
}

/** A column the compiler can see. Names are the field and the SQL name. */
type PartitionColumnInfo = {
  readonly field: string;
  readonly sql: string;
  readonly dataType: string;
  readonly generated: boolean;
  readonly nullable: boolean;
};

/** What the planner should do when the live table and the declaration differ. */
type PartitionChange =
  | { readonly kind: "same" }
  | {
      readonly kind: "attach";
      readonly missing: readonly PartitionChild[];
      /** Grandchildren the declaration adds to a sub-partitioned child that already exists. */
      readonly inside: readonly {
        readonly child: PartitionChild;
        readonly missing: readonly PartitionChild[];
      }[];
    }
  | {
      readonly kind: "convert";
      /** The existing table becomes this child. */
      readonly attach: PartitionChild;
      readonly others: readonly PartitionChild[];
    };

const TIME_UNITS = new Set(["year", "quarter", "month", "week", "day"]);

/**
 * Compiles `partition` and `partitions` into the catalog value.
 *
 * Throws OKM1932 when the option cannot be planned. A generated key is
 * OKM1920, the code the rest of the catalog already uses.
 *
 * @param table - SQL table name
 * @param partition - Author `partition` option
 * @param partitions - Author `partitions` map, or `undefined`
 * @param columns - Columns of the table
 * @param keys - Primary, unique, and exclusion column lists, in SQL names
 * @param now - Clock for the ahead window. The default is the current instant
 * @returns The catalog partition
 */
export function compilePartition(input: {
  readonly table: string;
  readonly partition: unknown;
  readonly partitions: unknown;
  readonly columns: readonly PartitionColumnInfo[];
  readonly keys: readonly (readonly string[])[];
  readonly nested?: true;
  readonly now?: ZoneInstant;
}): TablePartition {
  const option = record(input.partition, `Table ${input.table} partition`);
  const by = text(option.by, "partition.by") as PartitionMethod;
  if (by !== "range" && by !== "list" && by !== "hash") {
    refuse(
      `Table ${input.table} partition.by must be range, list, or hash.`,
      "Use range, list, or hash.",
    );
  }
  if (Array.isArray(option.key) && option.key.some(isExpr)) {
    refuse(
      `Table ${input.table} partition.key mixes columns and expressions, or lists more than one expression.`,
      "A key is column names, or one expression. Use one form.",
    );
  }
  const expression = isExpr(option.key) ? expressionKey(input, option.key) : undefined;
  const keyFields = expression === undefined ? keyList(option.key) : [];
  if (keyFields.length === 0 && expression === undefined) {
    refuse(`Table ${input.table} partition.key needs a column.`, "Name the partition columns.");
  }
  const keyColumns: readonly PartitionColumnInfo[] =
    expression === undefined
      ? keyFields.map((field) => {
          const column = input.columns.find((item) => item.field === field);
          if (column === undefined) {
            refuse(
              `Table ${input.table} partition key ${field} is not a column.`,
              "Name a column of this table.",
            );
          }
          if (column.generated) {
            throw new OkmError(
              "OKM1920",
              `Partition key ${input.table}.${column.sql} is generated. PostgreSQL refuses a generated partition key.`,
              { fix: { summary: "Partition by a base column." } },
            );
          }
          return column;
        })
      : [expression.column];
  if (by === "list" && keyColumns.length > 1) {
    refuse(
      `Table ${input.table} list partition has ${String(keyColumns.length)} key columns. PostgreSQL returns 42P17.`,
      "A list key is one column. Use a range with one value for each column, or hash.",
    );
  }
  if (input.nested === true && (by === "hash" || option.children !== undefined)) {
    refuse(
      `Table ${input.table} is a sub-partition and uses ${by === "hash" ? "hash" : "children"}.`,
      "A sub-partition is a range or a list with an explicit partitions map.",
    );
  }
  if (expression !== undefined && input.keys.length > 0) {
    refuse(
      `Table ${input.table} has an expression partition key and a primary key or a unique constraint. PostgreSQL returns 0A000: a unique key must include only plain partition columns.`,
      "Remove the primary key and the unique constraints, or partition by columns.",
    );
  }
  for (const columns of input.keys) {
    const missing = keyColumns.filter((column) => !columns.includes(column.sql));
    if (missing.length > 0) {
      refuse(
        `Table ${input.table} primary key, unique, or exclusion must include partition column ${missing.map((column) => column.sql).join(", ")}. PostgreSQL returns 0A000 otherwise.`,
        "Add every partition column to the primary key, the unique constraint, and the exclusion.",
      );
    }
  }
  if (option.children === "external") {
    if (
      input.partitions !== undefined ||
      option.width !== undefined ||
      option.modulus !== undefined
    ) {
      refuse(
        `Table ${input.table} is external and also managed. A table is one or the other.`,
        'Use children: "external" alone, or remove it and let OKM own the children.',
      );
    }
    return {
      method: by,
      columns: expression === undefined ? keyColumns.map((column) => column.sql) : [],
      ...(expression !== undefined ? { expression: expression.sql } : {}),
      ownership: "external",
    };
  }
  if (
    input.partitions !== undefined &&
    (option.width !== undefined || option.modulus !== undefined)
  ) {
    refuse(
      `Table ${input.table} sets a rule and an explicit partitions map.`,
      "Use a rule, a hash count, or partitions. Not more than one.",
    );
  }
  const columns = expression === undefined ? keyColumns.map((column) => column.sql) : [];
  const keyed = expression === undefined ? {} : { expression: expression.sql };
  if (
    by === "range" &&
    isTimestamptz(keyColumns[0]?.dataType ?? "") &&
    typeof option.timeZone !== "string"
  ) {
    refuse(
      `Table ${input.table} timestamptz key ${keyColumns[0]?.sql ?? ""} needs timeZone.`,
      "Set timeZone to an IANA time zone. Bounds are written with that zone's offset.",
    );
  }
  if (by === "hash") {
    const count = option.modulus;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
      refuse(`Table ${input.table} hash partition needs modulus of 1 or more.`, "Set modulus.");
    }
    const children: PartitionChild[] = [];
    for (let remainder = 0; remainder < count; remainder += 1) {
      children.push({
        suffix: `h${String(remainder)}`,
        bound: { kind: "hash", modulus: count, remainder },
      });
    }
    return { method: by, columns, ...keyed, ownership: "managed", count, children };
  }
  if (option.width !== undefined) {
    if (expression !== undefined || keyColumns.length !== 1) {
      refuse(
        `Table ${input.table} rule needs one key column.`,
        "Use one column, or list the partitions.",
      );
    }
    const column = keyColumns[0];
    if (column === undefined) refuse(`Table ${input.table} rule needs a key.`, "Name the key.");
    const rule = compileRule(input.table, option, column, input.now ?? zones().Now.instant());
    const children = expandRule(input.table, column, rule, input.now ?? zones().Now.instant());
    return { method: by, columns, ownership: "managed", rule, children };
  }
  const children = compileExplicit(
    input.table,
    by,
    keyColumns,
    input.partitions,
    typeof option.timeZone === "string" ? option.timeZone : undefined,
    (suffix, body) => subPartition(input, suffix, body),
  );
  return { method: by, columns, ...keyed, ownership: "managed", children };
}

/** A key that is one expression: the SQL, and a stand-in column that types its bounds. */
type ExpressionKey = { readonly sql: string; readonly column: PartitionColumnInfo };

/**
 * Prints a key expression and types it.
 *
 * The SQL is the text an expression index prints. The type is read from the nodes `okmodel/expr`
 * makes, as far as they say it: a column, a cast, `lower`, `length`, arithmetic on those. A node
 * that does not say its type leaves the key `unknown`, and its bounds are quoted literals the
 * server reads.
 */
function expressionKey(
  input: { readonly table: string; readonly columns: readonly PartitionColumnInfo[] },
  key: Parameters<typeof nodeOf>[0],
): ExpressionKey {
  const resolve = (field: string): string => {
    const column = input.columns.find((item) => item.field === field);
    if (column === undefined) {
      refuse(
        `Table ${input.table} partition key expression reads ${field}, which is not a column.`,
        "Name a column of this table inside col().",
      );
    }
    if (column.generated) {
      throw new OkmError(
        "OKM1920",
        `Partition key ${input.table}.${column.sql} is generated. PostgreSQL refuses a generated column in a partition key.`,
        { fix: { summary: "Partition by a base column." } },
      );
    }
    return column.sql;
  };
  const sql = printIndexText(key, resolve, resolve);
  const dataType = expressionType(nodeOf(key), input.columns) ?? "unknown";
  return {
    sql,
    column: { field: sql, sql, dataType, generated: false, nullable: true },
  };
}

/** The Postgres type a node has, or `undefined` when its helper does not say. */
function expressionType(node: Node, columns: readonly PartitionColumnInfo[]): string | undefined {
  switch (node.k) {
    case "col":
      return columns.find((column) => column.field === node.name)?.dataType;
    case "lit":
      if (typeof node.v === "string") return "text";
      if (typeof node.v === "boolean") return "boolean";
      if (typeof node.v === "bigint") return "bigint";
      return typeof node.v === "number" && Number.isInteger(node.v) ? "integer" : undefined;
    case "fn":
      if (node.name === "lower" || node.name === "upper") return "text";
      if (node.name === "length") return "integer";
      if (node.name === "coalesce" || node.name === "nullif") {
        const first = node.args[0];
        return first === undefined ? undefined : expressionType(first, columns);
      }
      return undefined;
    case "cast":
      return node.to;
    case "concat":
    case "json":
      return "text";
    case "op":
      return expressionType(node.a, columns) ?? expressionType(node.b, columns);
    default:
      return undefined;
  }
}

/**
 * The sub-partition of one entry of a `partitions` map, or nothing for a plain child.
 *
 * The entry's own `partition` option compiles its `partitions` as a table of its own, one level
 * down: the same checks run (typed bounds, overlap, the primary key holds both levels' columns),
 * and a third level is refused.
 */
function subPartition(
  input: Parameters<typeof compilePartition>[0],
  suffix: string,
  body: Readonly<Record<string, unknown>>,
): { readonly sub?: TablePartition } {
  if (body.partition === undefined && body.partitions === undefined) return {};
  const where = `Partition ${input.table}.${suffix}`;
  if (input.nested === true) {
    refuse(
      `${where} is partitioned again. OKM manages one level of sub-partitions.`,
      "Fold the third level into the second, or keep it outside OKM.",
    );
  }
  const feature = body.partition as Partial<PartitionFeature> | undefined;
  if (feature?.["~feature"] !== "partition" || typeof feature.compile !== "function") {
    refuse(
      `${where} sets partitions without partition from okmodel/pg/partition.`,
      "Set partition: partition({ by, key }) next to partitions on the same entry.",
    );
  }
  if (body.partitions === undefined) {
    refuse(
      `${where} sets partition without partitions.`,
      "A sub-partition needs an explicit partitions map.",
    );
  }
  const name = childName(input.table, suffix);
  const sub = feature.compile({
    table: name,
    partitions: body.partitions,
    columns: input.columns,
    keys: input.keys,
    nested: true,
  });
  // The grandchild names are checked here, so a name past 63 characters is refused before any SQL.
  for (const grandchild of sub.children ?? []) childName(name, grandchild.suffix);
  return { sub };
}

/**
 * Refuses a foreign key whose target is partitioned and whose columns omit a key.
 *
 * @param objects - Catalog objects, after every table is compiled
 */
export function refusePartitionForeignKeys(objects: readonly CatalogObject[]): void {
  const keys = new Map<string, readonly string[]>();
  for (const object of objects) {
    if (object.kind !== "table") continue;
    const partition = object.definition.partition;
    if (partition !== undefined) {
      const lower = (partition.children ?? []).flatMap((child) => child.sub?.columns ?? []);
      keys.set(object.identity.name, [...new Set([...partition.columns, ...lower])]);
    }
  }
  for (const object of objects) {
    if (object.kind !== "constraint" || object.definition.constraintKind !== "foreignKey") continue;
    const references = object.definition.references;
    if (references === undefined) continue;
    const needed = keys.get(references.parent.name);
    if (needed === undefined) continue;
    const missing = needed.filter((column) => !references.columns.includes(column));
    if (missing.length === 0) continue;
    refuse(
      `Foreign key ${object.identity.name} references partitioned table ${references.parent.name} without partition column ${missing.join(", ")}. PostgreSQL requires a unique key that includes every partition column.`,
      "Include the partition columns in the foreign key.",
    );
  }
}

/**
 * Compares a live partition with the declaration.
 *
 * A rule field is ignored. Children compare as instants. An external declaration
 * ignores children that already exist. Changing the method, the key, or a hash
 * count throws OKM1932.
 *
 * @param before - Partition read from the database. Absent when the table is plain
 * @param after - Partition the schema declares. Absent when the table is plain
 * @returns The change the planner should emit
 */
export function partitionChange(
  before: TablePartition | undefined,
  after: TablePartition | undefined,
): PartitionChange {
  if (before === undefined && after === undefined) return { kind: "same" };
  if (before === undefined && after !== undefined) {
    if (after.ownership === "external") return { kind: "same" };
    if (after.expression !== undefined) {
      refuse(
        "A plain table does not convert to a partition by an expression.",
        "Partition by columns, or create a new partitioned table and copy the rows.",
      );
    }
    const children = after.children ?? [];
    // The existing rows become one child, and a plain table cannot become sub-partitioned in place.
    const attach = children.find((child) => child.sub === undefined);
    if (attach === undefined) {
      refuse(
        "Converting a plain table needs a partition that is not sub-partitioned.",
        "Declare a range, a list, or a hash count, with one plain partition for the existing rows.",
      );
    }
    return { kind: "convert", attach, others: children.filter((child) => child !== attach) };
  }
  // A key `okm pull` could not write as `okmodel/expr` leaves the table declared plain. The server
  // keeps its partitions, and the plan neither rewrites nor refuses them.
  if (before?.expression !== undefined && after === undefined) return { kind: "same" };
  if (before !== undefined && after === undefined) {
    refuse(
      "Removing partition from a partitioned table is not planned.",
      "Detach the children with okm partitions maintain, then change the table in its own step.",
    );
  }
  if (before === undefined || after === undefined) return { kind: "same" };
  if (
    before.method !== after.method ||
    !sameColumns(before.columns, after.columns) ||
    before.expression !== after.expression
  ) {
    refuse(
      `Partition key of ${keyText(after)} (${after.method}) does not match the live ${keyText(before)} (${before.method}).`,
      "Keep the method and the key. A change needs a new table and a copy.",
    );
  }
  if (after.ownership === "external") return { kind: "same" };
  if (after.method === "hash" && after.count !== undefined) {
    const live = (before.children ?? []).filter((child) => child.bound.kind === "hash").length;
    if (live > 0 && live !== after.count) {
      refuse(
        `Hash modulus is ${String(after.count)} and the table has ${String(live)} partitions. PostgreSQL cannot change the modulus in place.`,
        "Create a new hash table and copy the rows.",
      );
    }
  }
  const missing = missingChildren(before.children ?? [], after.children ?? []);
  const inside = insideChanges(before, after);
  if (missing.length === 0 && inside.length === 0) return { kind: "same" };
  return { kind: "attach", missing, inside };
}

/** The key as a person reads it: the columns, or the expression. */
function keyText(partition: TablePartition): string {
  return partition.expression ?? partition.columns.join(", ");
}

/**
 * What the declaration adds inside partitions that exist, one level down.
 *
 * A grandchild the live child lacks is a plain create. Anything else that differs inside an
 * existing partition (a plain partition declared with sub-partitions, a sub-partition declared
 * plain, another method or key, a grandchild whose bound changed) is OKM1932: no step rewrites a
 * partition in place.
 */
function insideChanges(
  before: TablePartition,
  after: TablePartition,
): readonly { readonly child: PartitionChild; readonly missing: readonly PartitionChild[] }[] {
  const found: { child: PartitionChild; missing: readonly PartitionChild[] }[] = [];
  for (const child of after.children ?? []) {
    const live = (before.children ?? []).find((item) => sameBound(item.bound, child.bound));
    if (live === undefined || (live.sub === undefined && child.sub === undefined)) continue;
    const name = `${live.suffix}`;
    if (live.sub === undefined || child.sub === undefined) {
      refuse(
        `Partition ${name} is ${live.sub === undefined ? "plain on the server and declared with sub-partitions" : "sub-partitioned on the server and declared plain"}.`,
        "A partition does not gain or lose its sub-partitions in place. Create a new partition for that range, move the rows, and drop the old one.",
      );
    }
    if (
      live.sub.method !== child.sub.method ||
      !sameColumns(live.sub.columns, child.sub.columns) ||
      live.sub.expression !== child.sub.expression
    ) {
      refuse(
        `Sub-partition key of ${name} is ${keyText(child.sub)} (${child.sub.method}) and the live one is ${keyText(live.sub)} (${live.sub.method}).`,
        "Keep the method and the key of a sub-partition. A change needs a new partition and a copy.",
      );
    }
    const liveSubs = live.sub.children ?? [];
    const missing = missingChildren(liveSubs, child.sub.children ?? []);
    for (const grandchild of missing) {
      if (liveSubs.some((item) => item.suffix === grandchild.suffix)) {
        refuse(
          `Partition ${name}_${grandchild.suffix} has another bound on the server than the declaration.`,
          "A bound does not change in place. Declare a new partition for the new range, move the rows, and drop the old one.",
        );
      }
    }
    if (missing.length > 0) found.push({ child: live, missing });
  }
  return found;
}

/**
 * Names the constraints a conversion puts on the new parent. The plan creates none of them again.
 *
 * The primary key is always one: `create table` writes it. A `unique` is one when the plain table
 * has it, changed or not. The rest is what the plain table can already hold: a check or an
 * exclusion on its columns, and a foreign key whose columns and referenced key exist. A check is
 * taken only when it is unchanged. The plan refuses a foreign key this leaves out, and adds
 * anything else after the conversion.
 *
 * @param table - SQL table name
 * @param after - Catalog the declaration compiled
 * @param before - Catalog that holds the plain table
 * @param changed - Constraints of the table whose definition differs between the two
 * @returns Constraint names
 */
export function conversionCovers(
  table: string,
  after: Catalog,
  before: Catalog,
  changed: ReadonlySet<string>,
): readonly string[] {
  const stored = new Set<string>();
  const held = new Set<string>();
  for (const object of before.objects) {
    if (object.kind === "column" && object.identity.parent.name === table) {
      stored.add(object.identity.name);
    }
    if (object.kind === "constraint" && object.identity.parent.name === table) {
      held.add(object.identity.name);
    }
  }
  const names: string[] = [];
  for (const object of after.objects) {
    if (object.kind !== "constraint" || object.identity.parent.name !== table) continue;
    const { constraintKind, columns, references } = object.definition;
    const name = object.identity.name;
    const takes =
      constraintKind === "primaryKey"
        ? true
        : constraintKind === "unique"
          ? held.has(name)
          : constraintKind === "check"
            ? held.has(name) && !changed.has(name)
            : constraintKind === "exclusion"
              ? columns.every((column) => stored.has(column))
              : constraintKind === "foreignKey" &&
                references !== undefined &&
                columns.every((column) => stored.has(column)) &&
                (pointsAtItself(object)
                  ? keyOn(after, table, references.columns, held)
                  : keyOn(before, references.parent.name, references.columns));
    if (takes) names.push(name);
  }
  return names;
}

/** Whether a foreign key references the table that holds it. */
export function pointsAtItself(constraint: ConstraintObject): boolean {
  const target = constraint.definition.references?.parent;
  const parent = constraint.identity.parent;
  return (
    target !== undefined &&
    target.name === parent.name &&
    JSON.stringify(target.namespace) === JSON.stringify(parent.namespace)
  );
}

/**
 * Whether a table has a primary key or `unique` on exactly these columns. `held` limits `unique` to
 * the ones the new parent is created with.
 */
function keyOn(
  catalog: Catalog,
  table: string,
  columns: readonly string[],
  held?: ReadonlySet<string>,
): boolean {
  return catalog.objects.some((object) => {
    if (object.kind !== "constraint" || object.identity.parent.name !== table) return false;
    const kind = object.definition.constraintKind;
    if (kind !== "primaryKey" && kind !== "unique") return false;
    if (kind === "unique" && held !== undefined && !held.has(object.identity.name)) return false;
    const own = object.definition.columns;
    return own.length === columns.length && columns.every((column) => own.includes(column));
  });
}

/**
 * Names views and inbound foreign keys that block conversion.
 *
 * @param table - SQL table name
 * @param catalog - Catalog that already contains the plain table
 * @returns One line per blocker. Empty when conversion can run
 */
export function conversionBlockers(table: string, catalog: Catalog): readonly string[] {
  const blockers: string[] = [];
  for (const object of catalog.objects) {
    if (
      object.kind === "constraint" &&
      object.definition.constraintKind === "foreignKey" &&
      object.definition.references?.parent.name === table &&
      !pointsAtItself(object)
    ) {
      blockers.push(`inbound foreign key ${object.identity.parent.name}.${object.identity.name}`);
    }
    if (
      (object.kind === "view" || object.kind === "materializedView") &&
      object.dependencies.some((edge) => dependsOnTable(edge.target, table))
    ) {
      blockers.push(
        `${object.kind === "view" ? "view" : "materialized view"} ${object.identity.name}`,
      );
    }
  }
  return blockers;
}

function dependsOnTable(target: ObjectIdentity, table: string): boolean {
  if (target.kind === "table" && target.name === table) return true;
  return target.kind === "column" && target.parent.name === table;
}

/**
 * Reports whether two bounds are the same instant or the same literal.
 *
 * Time text is compared as an instant, so `+00` and an explicit zone offset match.
 *
 * @param left - Declared or read bound
 * @param right - The other bound
 * @returns `true` when a row in one would be in the other
 */
export function sameBound(left: PartitionBound, right: PartitionBound): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "default" && right.kind === "default") return true;
  if (left.kind === "hash" && right.kind === "hash") {
    return left.modulus === right.modulus && left.remainder === right.remainder;
  }
  if (left.kind === "list" && right.kind === "list") {
    return sameList(left.values, right.values);
  }
  if (left.kind === "range" && right.kind === "range") {
    return sameEndpoint(left.from, right.from) && sameEndpoint(left.to, right.to);
  }
  return false;
}

/**
 * Parses `pg_get_expr(relpartbound)` read in UTC.
 *
 * @param text - Bound expression, or an empty string
 * @returns The bound, or `undefined` when the text is not a partition bound
 */
export function parseBound(text: string): PartitionBound | undefined {
  const trimmed = text.trim();
  if (trimmed === "DEFAULT") return { kind: "default" };
  const hash = /WITH \(modulus (\d+), remainder (\d+)\)/i.exec(trimmed);
  if (hash?.[1] !== undefined && hash[2] !== undefined) {
    return { kind: "hash", modulus: Number(hash[1]), remainder: Number(hash[2]) };
  }
  const list = /IN \((.*)\)/i.exec(trimmed);
  if (list?.[1] !== undefined) {
    return {
      kind: "list",
      values: splitSqlList(list[1]).map((item) => (item === "NULL" ? null : unquoteSql(item))),
    };
  }
  const range = /FROM \((.*)\) TO \((.*)\)/i.exec(trimmed);
  if (range?.[1] !== undefined && range[2] !== undefined) {
    return { kind: "range", from: readEndpoint(range[1]), to: readEndpoint(range[2]) };
  }
  return undefined;
}

/**
 * Days from `now` until the last range partition ends.
 *
 * @param children - Declared or live children
 * @param nowMs - Clock as epoch milliseconds
 * @returns Whole days, or `undefined` when no range child has a time bound
 */
export function daysLeft(children: readonly PartitionChild[], nowMs: number): number | undefined {
  let latest: ZoneInstant | undefined;
  for (const child of children) {
    if (child.bound.kind !== "range") continue;
    const end = parseInstant(plainText(child.bound.to));
    if (end === undefined) continue;
    if (latest === undefined || zones().Instant.compare(end, latest) > 0) latest = end;
  }
  if (latest === undefined) return undefined;
  const ms = latest.epochMilliseconds - nowMs;
  return Math.floor(ms / 86_400_000);
}

/**
 * Children whose upper bound is older than `keep`.
 *
 * @param children - Live children
 * @param rule - Declared keep window
 * @param nowMs - Clock as epoch milliseconds
 * @returns Suffixes maintain should detach or drop
 */
export function expiredSuffixes(
  children: readonly PartitionChild[],
  rule: PartitionRule | undefined,
  nowMs: number,
): readonly string[] {
  if (rule?.keepFor === undefined) return [];
  const span = parseSpan(rule.keepFor);
  if (span === undefined) return [];
  const now = zones().Instant.from(new Date(nowMs).toISOString());
  const cutoff = now.toZonedDateTimeISO("UTC").subtract(span).toInstant();
  const expired: string[] = [];
  for (const child of children) {
    if (child.bound.kind !== "range") continue;
    const end = parseInstant(plainText(child.bound.to));
    if (end !== undefined && zones().Instant.compare(end, cutoff) <= 0) expired.push(child.suffix);
  }
  return expired;
}

/**
 * The managed rule that reproduces range children exactly, for `okm pull`.
 *
 * A rule is returned only when expanding it now gives those children and no others: the
 * children are contiguous, every bound is UTC midnight, and the width is a calendar `every`.
 * Anything else is `undefined`, and the caller writes the bounds out. `ahead` is the number of
 * children after the current period, not a guess.
 *
 * @param children - Live children
 * @param dataType - Key type
 * @param now - Clock for the current period. The default is the current instant
 * @returns The rule, or `undefined` when no rule reproduces the children
 */
export function pullRule(
  children: readonly PartitionChild[],
  dataType: string,
  now?: ZoneInstant,
): PartitionRule | undefined {
  if (children.length < 2 || !(dataType === "date" || isTimestamptz(dataType))) return undefined;
  const live: PartitionBound[] = children.map((child) => child.bound);
  const starts = live.map((bound) =>
    bound.kind === "range" && typeof bound.from === "string" ? bound.from : undefined,
  );
  if (starts.includes(undefined)) return undefined;
  const first = [...(starts as string[])].sort()[0] ?? "";
  const at = dataType === "date" ? {} : { at: "UTC" };
  for (const every of TIME_UNITS) {
    for (let ahead = 0; ahead < children.length; ahead += 1) {
      const rule: PartitionRule = { every, from: first.slice(0, 10), ahead, ...at };
      let made: readonly PartitionChild[];
      try {
        made = expandTime("t", dataType, rule, now ?? zones().Now.instant());
      } catch {
        break;
      }
      if (made.length > children.length) break;
      if (
        made.length === children.length &&
        made.every((child) => live.some((bound) => sameBound(bound, child.bound)))
      ) {
        return rule;
      }
    }
  }
  return undefined;
}

/**
 * SQL boolean for one bound. Empty for a default partition.
 *
 * @param columns - SQL column names
 * @param dataTypes - Column types, parallel to `columns`
 * @param bound - Child bound
 * @returns The check expression, or `true` for a default
 */
export function boundCheck(
  columns: readonly string[],
  dataTypes: readonly string[],
  bound: PartitionBound,
  parent?: string,
): string {
  const column = columns[0];
  if (column === undefined || dataTypes[0] === undefined) return "true";
  const quoted = quoteIdent(column);
  if (bound.kind === "default") return "true";
  if (bound.kind === "list") {
    const real = bound.values.filter((value) => value !== null);
    const test = real.length === 0 ? "" : `${quoted} in (${real.map(listLiteral).join(", ")})`;
    const empty = real.length === bound.values.length ? "" : `${quoted} is null`;
    return [test, empty].filter(Boolean).join(" or ");
  }
  if (bound.kind === "hash") {
    const args = columns.map((name) => quoteIdent(name)).join(", ");
    const relation = parent ?? "tableoid";
    return `satisfies_hash_partition(${relation}, ${String(bound.modulus)}, ${String(bound.remainder)}, ${args})`;
  }
  const sides = [
    rangeSide(columns, dataTypes, bound.from, true),
    rangeSide(columns, dataTypes, bound.to, false),
  ].filter(Boolean);
  return sides.length === 0 ? "true" : sides.join(" and ");
}

/** One side of a range as a comparison of the columns before the first keyword. Empty when open. */
function rangeSide(
  columns: readonly string[],
  dataTypes: readonly string[],
  end: PartitionEndpoint,
  lower: boolean,
): string {
  const list = endpointParts(end);
  const keyword = list.find((part) => typeof part !== "string");
  const count = keyword === undefined ? list.length : list.indexOf(keyword);
  if (count === 0) return "";
  const high = typeof keyword === "object" && keyword.keyword === "MAXVALUE";
  const operator = lower ? (high ? ">" : ">=") : high ? "<=" : "<";
  const names = columns.slice(0, count).map(quoteIdent).join(", ");
  const values = endpointSql(end, dataTypes, count);
  return count === 1 ? `${names} ${operator} ${values}` : `(${names}) ${operator} (${values})`;
}

/**
 * `FOR VALUES` clause for one bound.
 *
 * @param bound - Child bound
 * @param dataTypes - Key column types, parallel to the key. They quote a range literal
 * @returns The clause, including `for values` or `default`
 */
export function boundSql(bound: PartitionBound, dataTypes: readonly string[]): string {
  if (bound.kind === "default") return "default";
  if (bound.kind === "list") {
    return `for values in (${bound.values.map(listLiteral).join(", ")})`;
  }
  if (bound.kind === "hash") {
    return `for values with (modulus ${String(bound.modulus)}, remainder ${String(bound.remainder)})`;
  }
  return `for values from (${endpointSql(bound.from, dataTypes)}) to (${endpointSql(bound.to, dataTypes)})`;
}

function listLiteral(value: string | null): string {
  return value === null ? "null" : quoteLiteral(value);
}

function endpointParts(end: PartitionEndpoint): readonly PartitionEndpointValue[] {
  return typeof end === "string" ? [end] : end;
}

function plainText(end: PartitionEndpoint): string {
  return typeof end === "string" ? end : "";
}

function endpointSql(end: PartitionEndpoint, dataTypes: readonly string[], count?: number): string {
  return endpointParts(end)
    .slice(0, count)
    .map((part, index) =>
      typeof part === "string" ? sqlLiteral(part, dataTypes[index] ?? "text") : part.keyword,
    )
    .join(", ");
}

/** Reads the inside of `FROM (...)`: a value for each column, or a keyword. */
function readEndpoint(inside: string): PartitionEndpoint {
  const parts = splitSqlList(inside).map((item): PartitionEndpointValue => {
    const keyword = item.toUpperCase();
    return keyword === "MINVALUE" || keyword === "MAXVALUE"
      ? { keyword }
      : canonicalEndpoint(unquoteSql(item));
  });
  const [only] = parts;
  return parts.length === 1 && typeof only === "string" ? only : parts;
}

/**
 * Child SQL name.
 *
 * @param table - Parent SQL name
 * @param suffix - Suffix after the underscore
 * @returns `{table}_{suffix}`
 */
export function childName(table: string, suffix: string): string {
  const name = `${table}_${suffix}`;
  if (name.length > 63) {
    refuse(
      `Partition name ${name} is longer than 63 characters.`,
      "Shorten the table name or the partition suffix.",
    );
  }
  return name;
}

function compileRule(
  table: string,
  option: Readonly<Record<string, unknown>>,
  column: PartitionColumnInfo,
  now: ZoneInstant,
): PartitionRule {
  const every = text(option.width, "partition.width");
  const from = text(option.origin, "partition.origin");
  const ahead = option.ahead;
  if (typeof ahead !== "number" || !Number.isInteger(ahead) || ahead < 0) {
    refuse(`Table ${table} partition.ahead must be a whole number.`, "Set ahead to 0 or more.");
  }
  const time = isTime(column.dataType);
  const numeric = isIntegerType(column.dataType);
  if (!time && !numeric) {
    refuse(
      `Table ${table} rule key ${column.sql} is ${column.dataType}. A rule needs timestamptz, date, or an integer.`,
      "Use an explicit partitions map for this type.",
    );
  }
  if (column.dataType === "timestamp" || column.dataType.startsWith("timestamp(")) {
    refuse(
      `Table ${table} key ${column.sql} is timestamp without a time zone.`,
      "Use timestamptz so every bound has an instant.",
    );
  }
  let at: string | undefined;
  if (time && column.dataType !== "date") {
    at = text(option.timeZone, "partition.timeZone");
    try {
      now.toZonedDateTimeISO(at);
    } catch {
      refuse(
        `Table ${table} timeZone ${at} is not an IANA time zone.`,
        "Use a zone such as Asia/Riyadh.",
      );
    }
  }
  if (time && !TIME_UNITS.has(every)) {
    refuse(
      `Table ${table} width ${every} is not a time unit.`,
      "Use year, quarter, month, week, or day.",
    );
  }
  if (numeric && !/^\d+$/.test(every)) {
    refuse(
      `Table ${table} numeric width must be a positive integer.`,
      "Use a whole number of the key type.",
    );
  }
  const keep = option.retain;
  let keepFor: string | undefined;
  let keepThen: "detach" | "drop" | undefined;
  if (keep !== undefined) {
    const body = record(keep, "partition.retain");
    closedKeys("partition({ retain })", body, ["for", "then"]);
    keepFor = text(body.for, "partition.retain.for");
    if (parseSpan(keepFor) === undefined && numericSpan(keepFor) === undefined) {
      refuse(
        `Table ${table} retain.for ${keepFor} is not a count and a unit.`,
        'Use a span such as "13 months".',
      );
    }
    keepThen =
      body.then === undefined || body.then === "detach"
        ? "detach"
        : body.then === "drop"
          ? "drop"
          : undefined;
    if (keepThen === undefined) {
      refuse(
        `Table ${table} retain.then must be detach or drop.`,
        "Use detach, or drop with --allow-protected.",
      );
    }
  }
  return {
    every,
    from,
    ahead,
    ...(at !== undefined ? { at } : {}),
    ...(keepFor !== undefined ? { keepFor } : {}),
    ...(keepThen !== undefined ? { keepThen } : {}),
  };
}

function expandRule(
  table: string,
  column: PartitionColumnInfo,
  rule: PartitionRule,
  now: ZoneInstant,
): readonly PartitionChild[] {
  if (isIntegerType(column.dataType)) return expandNumeric(table, column, rule);
  return expandTime(table, column.dataType, rule, now);
}

function expandTime(
  table: string,
  dataType: string,
  rule: PartitionRule,
  now: ZoneInstant,
): readonly PartitionChild[] {
  const zone = rule.at ?? "UTC";
  const start = alignTime(rule.from, rule.every, zone, dataType);
  const current = alignInstant(now, rule.every, zone, dataType);
  const last =
    zones().PlainDate.compare(current, start) < 0
      ? addUnit(start, rule.every, Math.max(rule.ahead - 1, 0))
      : addUnit(current, rule.every, rule.ahead);
  const children: PartitionChild[] = [];
  let cursor = start;
  for (let guard = 0; guard < 10_000; guard += 1) {
    if (zones().PlainDate.compare(cursor, last) > 0) break;
    const next = addUnit(cursor, rule.every, 1);
    children.push({
      suffix: timeSuffix(cursor, rule.every),
      bound: {
        kind: "range",
        from: endpoint(cursor, zone, dataType),
        to: endpoint(next, zone, dataType),
      },
    });
    cursor = next;
  }
  assertNoOverlap(table, [dataType], children);
  return children;
}

function expandNumeric(
  table: string,
  column: PartitionColumnInfo,
  rule: PartitionRule,
): readonly PartitionChild[] {
  const step = BigInt(rule.every);
  if (step <= 0n)
    refuse(`Table ${table} numeric width must be positive.`, "Use a positive integer.");
  let from: bigint;
  try {
    from = BigInt(rule.from);
  } catch {
    refuse(`Table ${table} origin must be an integer.`, "Use a whole number.");
  }
  const children: PartitionChild[] = [];
  const count = Math.max(rule.ahead, 1);
  for (let index = 0; index < count; index += 1) {
    const lower = from + step * BigInt(index);
    const upper = lower + step;
    for (const bound of [lower, upper]) {
      if (typedText(column.dataType, bound.toString()) === undefined) {
        refuse(
          `Table ${table} rule makes the bound ${bound.toString()} for the ${column.dataType} key ${column.sql}.`,
          expects(column.dataType),
        );
      }
    }
    children.push({
      suffix: lower < 0n ? `m${(-lower).toString()}` : lower.toString(),
      bound: { kind: "range", from: lower.toString(), to: upper.toString() },
    });
  }
  return children;
}

function compileExplicit(
  table: string,
  by: "range" | "list",
  columns: readonly PartitionColumnInfo[],
  partitions: unknown,
  at: string | undefined,
  sub: (
    suffix: string,
    body: Readonly<Record<string, unknown>>,
  ) => { readonly sub?: TablePartition },
): readonly PartitionChild[] {
  if (partitions === undefined || typeof partitions !== "object" || partitions === null) {
    refuse(
      `Table ${table} needs a partitions map.`,
      "Set partitions: { name: { in } | { from, to } | { default: true } }.",
    );
  }
  const entries = Object.entries(partitions as Record<string, unknown>);
  if (entries.length === 0) {
    refuse(`Table ${table} partitions map is empty.`, "Name at least one partition.");
  }
  const children: PartitionChild[] = [];
  let defaults = 0;
  for (const [suffix, value] of entries) {
    if (!PARTITION_SUFFIX.test(suffix)) {
      refuse(
        `Partition suffix ${suffix} is not an identifier.`,
        "Use letters, digits, and underscores.",
      );
    }
    const where = `Partition ${table}.${suffix}`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      refuseValue(where, "a partition", value, "Pass { in }, { from, to }, or { default: true }.");
    }
    closedKeys(where, value, ["in", "from", "to", "default", "partition", "partitions"]);
    const body = record(value, `partitions.${suffix}`);
    const below = sub(suffix, body);
    if (body.default === true) {
      defaults += 1;
      children.push({ suffix, bound: { kind: "default" }, ...below });
      continue;
    }
    if (Array.isArray(body.in)) {
      if (by !== "list") {
        refuse(`Table ${table} range partition ${suffix} uses in.`, "Use from and to for a range.");
      }
      const column = columns[0];
      if (column === undefined || body.in.length === 0) {
        refuse(`${where} needs key values in in.`, "List the key values.");
      }
      const values = body.in.map((item: unknown) => {
        if (item !== null) return boundValue(where, column, item, "UTC");
        if (!column.nullable) {
          refuse(
            `${where} lists NULL and ${column.sql} is NOT NULL.`,
            "Make the key nullable, or drop null.",
          );
        }
        return null;
      });
      children.push({ suffix, bound: { kind: "list", values }, ...below });
      continue;
    }
    if (body.from !== undefined && body.to !== undefined) {
      if (by !== "range") {
        refuse(`Table ${table} list partition ${suffix} uses from and to.`, "Use in for a list.");
      }
      const zone = at ?? "UTC";
      const [from, to] = [body.from, body.to].map((end) => {
        const items: readonly unknown[] = Array.isArray(end) ? end : [end];
        if (items.length !== columns.length) {
          refuse(
            `${where} has ${String(items.length)} values for ${String(columns.length)} key columns.`,
            "Give one value for each key column.",
          );
        }
        const parts = items.map((item, index): PartitionEndpointValue => {
          const kind = keywordOf(item);
          if (kind !== undefined) return { keyword: kind };
          if (item === null)
            refuse(`${where} has NULL in a range.`, "A range bound is never NULL.");
          return boundValue(where, columns[index] as PartitionColumnInfo, item, zone);
        });
        const [only] = parts;
        return parts.length === 1 && typeof only === "string" ? only : parts;
      }) as [PartitionEndpoint, PartitionEndpoint];
      children.push({ suffix, bound: { kind: "range", from, to }, ...below });
      continue;
    }
    refuse(
      `Partition ${table}.${suffix} needs in, from and to, or default.`,
      "Use one of those three forms.",
    );
  }
  if (defaults > 1)
    refuse(`Table ${table} has more than one default partition.`, "Keep a single default.");
  assertNoOverlap(
    table,
    columns.map((column) => column.dataType),
    children,
  );
  return children;
}

function keywordOf(value: unknown): "MINVALUE" | "MAXVALUE" | undefined {
  if (value === MINVALUE) return "MINVALUE";
  if (value === MAXVALUE) return "MAXVALUE";
  return undefined;
}

/** The word a bound message should print. A keyword is its SQL name. */
function boundLabel(value: unknown): string {
  return keywordOf(value) ?? String(value);
}

/** Bits of each integer column type. */
const INTEGER_WIDTH: ReadonlyMap<string, bigint> = new Map([
  ["int2", 16n],
  ["smallint", 16n],
  ["int4", 32n],
  ["integer", 32n],
  ["int8", 64n],
  ["bigint", 64n],
]);

/** `numeric`, with a precision and scale when the column has them. */
const NUMERIC = /^(?:numeric|decimal)(?:\((\d+)(?:,\s*(\d+))?\))?$/;

/** The first value past the top of an integer of this many bits, as a positive number. */
function limitOf(width: bigint): bigint {
  return 2n ** (width - 1n);
}

/**
 * One key value as stored text, in the form the server prints it back.
 *
 * An integer key takes a number or a bigint, a boolean key takes `true` or `false`, and every other
 * key takes text that `typedText` or the time reader accepts. Anything else is OKM1932.
 */
function boundValue(
  where: string,
  column: PartitionColumnInfo,
  value: unknown,
  zone: string,
): string {
  const type = column.dataType;
  let found: string | undefined;
  if (isTime(type) && type !== "date") {
    zones();
    if (typeof value === "string") {
      const instant = hasOffset(value) ? parseInstant(value) : localInstant(value, zone);
      found = instant === undefined ? undefined : formatInstant(instant);
    }
  } else if (isIntegerType(type)) {
    if (typeof value === "bigint" || Number.isSafeInteger(value)) {
      found = typedText(type, String(value));
    }
  } else if (type === "boolean") {
    if (typeof value === "boolean") found = String(value);
  } else if (typeof value === "string") {
    found = typedText(type, value);
  }
  if (found === undefined) {
    refuse(`${where} has ${boundLabel(value)} for the ${type} key ${column.sql}.`, expects(type));
  }
  return found;
}

/** What a key of this type takes, for the fix line of a refused value. */
function expects(type: string): string {
  const width = INTEGER_WIDTH.get(type);
  if (width !== undefined) {
    return `A ${type} key holds ${String(-limitOf(width))} to ${String(limitOf(width) - 1n)}, as a number or a bigint.`;
  }
  if (type === "date") return "A date key takes YYYY-MM-DD for a real day.";
  if (isTime(type)) return "A time key takes an ISO date and time.";
  if (type === "boolean") return "A boolean key takes true or false.";
  if (type === "uuid") return "A uuid key takes 32 hex digits.";
  return NUMERIC.test(type) ? `A ${type} key takes decimal text that fits.` : "Use a string.";
}

/**
 * Reads one key value of a type the server checks, as the text it prints back.
 *
 * `undefined` when the server would refuse it: an integer outside its width, a date that is not a
 * day, a decimal that does not fit `numeric(p,s)` after rounding, a uuid that is not 32 hex digits.
 * Other types pass as they are. The compiler checks a declared bound with this, and the SQL writer
 * prints an integer bare only when this reads it.
 */
function typedText(type: string, text: string): string | undefined {
  const width = INTEGER_WIDTH.get(type);
  if (width !== undefined) {
    if (!/^-?\d+$/.test(text)) return undefined;
    const limit = limitOf(width);
    const value = BigInt(text);
    return value >= -limit && value < limit ? text : undefined;
  }
  if (type === "date") return validDate(text) ? text : undefined;
  if (type === "uuid") {
    const hex = text.replaceAll("-", "").toLowerCase();
    const shape = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})$/i;
    return shape.test(text)
      ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
      : undefined;
  }
  const decimal = NUMERIC.exec(type);
  return decimal === null ? text : decimalText(text.trim(), decimal[1], decimal[2]);
}

/** A `YYYY-MM-DD` that is a day: month 1 to 12, a day that month has, leap days included. */
function validDate(text: string): boolean {
  const match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return year >= 1 && days !== undefined && day >= 1 && day <= days;
}

/**
 * Decimal text as `numeric(precision, scale)` prints it. Digits past the scale round half away from
 * zero, like the server, and a value with more digits than `precision - scale` before the point
 * is refused. Without a precision, the digits stay as written.
 */
function decimalText(
  text: string,
  precision: string | undefined,
  scale: string | undefined,
): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (match === null || ((match[2] ?? "") === "" && (match[3] ?? "") === "")) return undefined;
  const negative = match[1] === "-";
  const whole = (match[2] ?? "").replace(/^0+(?=\d)/, "") || "0";
  const fraction = match[3] ?? "";
  if (precision === undefined) {
    const zero = /^0*$/.test(whole + fraction);
    return `${negative && !zero ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
  }
  const places = Number(scale ?? 0);
  let units = BigInt(whole + fraction.slice(0, places).padEnd(places, "0"));
  if (fraction.charCodeAt(places) >= 53) units += 1n;
  if (units >= 10n ** BigInt(precision)) return undefined;
  const digits = units.toString().padStart(places + 1, "0");
  const point = digits.length - places;
  const body = places === 0 ? digits : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return units === 0n || !negative ? body : `-${body}`;
}

function localInstant(value: string, zone: string): ZoneInstant | undefined {
  try {
    return zones()
      .PlainDateTime.from(value.length <= 10 ? `${value}T00:00:00` : value.replace(" ", "T"))
      .toZonedDateTime(zone)
      .toInstant();
  } catch {
    return undefined;
  }
}

/** Orders two endpoints column by column. `NaN` when a text column would have to be compared. */
function order(
  left: PartitionEndpoint,
  right: PartitionEndpoint,
  types: readonly string[],
): number {
  const b = endpointParts(right);
  for (const [index, part] of endpointParts(left).entries()) {
    const type = types[index] ?? "";
    const whole = isIntegerType(type);
    const [x, y] = [part, b[index]].map((item) => {
      if (item === undefined) return Number.NaN;
      if (typeof item !== "string") {
        return item.keyword === "MINVALUE" ? (whole ? -Infinity : "") : whole ? Infinity : "\uffff";
      }
      return whole ? BigInt(item) : isTime(type) ? item : Number.NaN;
    }) as [number, number];
    if (x < y) return -1;
    if (x > y) return 1;
    if (x != y) return Number.NaN;
  }
  return 0;
}

function assertNoOverlap(
  table: string,
  types: readonly string[],
  children: readonly PartitionChild[],
): void {
  const seen = new Set<string | null>();
  const ranges: {
    readonly suffix: string;
    readonly from: PartitionEndpoint;
    readonly to: PartitionEndpoint;
  }[] = [];
  for (const child of children) {
    if (child.bound.kind === "list") {
      for (const value of child.bound.values) {
        if (seen.has(value)) {
          refuse(
            `Table ${table} lists ${value ?? "NULL"} in more than one partition.`,
            "Keep each value in one partition.",
          );
        }
        seen.add(value);
      }
    }
    if (child.bound.kind === "range") ranges.push({ suffix: child.suffix, ...child.bound });
  }
  for (const [index, left] of ranges.entries()) {
    for (const right of ranges.slice(index + 1)) {
      if (order(left.from, right.to, types) < 0 && order(right.from, left.to, types) < 0) {
        refuse(
          `Table ${table} partitions ${left.suffix} and ${right.suffix} overlap.`,
          "Make each range start where the previous one ends.",
        );
      }
    }
  }
}

function missingChildren(
  before: readonly PartitionChild[],
  after: readonly PartitionChild[],
): readonly PartitionChild[] {
  return after.filter((child) => !before.some((live) => sameBound(live.bound, child.bound)));
}

function alignTime(from: string, _every: string, zone: string, dataType: string): ZoneDate {
  try {
    if (dataType === "date") return zones().PlainDate.from(from.slice(0, 10));
    if (hasOffset(from)) {
      return zones()
        .Instant.from(normalizeInstantText(from))
        .toZonedDateTimeISO(zone)
        .toPlainDate();
    }
    return zones().PlainDate.from(from.slice(0, 10));
  } catch {
    refuse(`origin ${from} is not a date in ${zone}.`, "Use YYYY-MM-DD.");
  }
}

function alignInstant(now: ZoneInstant, every: string, zone: string, dataType: string): ZoneDate {
  const local = now.toZonedDateTimeISO(zone).toPlainDate();
  if (dataType === "date" || every === "day") return local;
  if (every === "week") return local.subtract({ days: local.dayOfWeek - 1 });
  if (every === "month")
    return zones().PlainDate.from({ year: local.year, month: local.month, day: 1 });
  if (every === "quarter") {
    const month = local.month - ((local.month - 1) % 3);
    return zones().PlainDate.from({ year: local.year, month, day: 1 });
  }
  if (every === "year") return zones().PlainDate.from({ year: local.year, month: 1, day: 1 });
  return local;
}

function addUnit(date: ZoneDate, every: string, count: number): ZoneDate {
  if (every === "day") return date.add({ days: count });
  if (every === "week") return date.add({ weeks: count });
  if (every === "month") return date.add({ months: count });
  if (every === "quarter") return date.add({ months: count * 3 });
  if (every === "year") return date.add({ years: count });
  return date;
}

function timeSuffix(date: ZoneDate, every: string): string {
  const year = String(date.year);
  const month = String(date.month).padStart(2, "0");
  const day = String(date.day).padStart(2, "0");
  if (every === "year") return year;
  if (every === "quarter") return `${year}_q${String(Math.floor((date.month - 1) / 3) + 1)}`;
  if (every === "month") return `${year}_${month}`;
  if (every === "week") {
    const week = isoWeek(date);
    return `${String(week.year)}_w${String(week.week).padStart(2, "0")}`;
  }
  return `${year}_${month}_${day}`;
}

function endpoint(date: ZoneDate, zone: string, dataType: string): string {
  if (dataType === "date") return date.toString();
  const instant = date.toPlainDateTime().toZonedDateTime(zone).toInstant();
  return formatInstant(instant);
}

function formatInstant(instant: ZoneInstant): string {
  const utc = instant.toZonedDateTimeISO("UTC");
  const plain = utc.toPlainDateTime();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${plain.year}-${pad(plain.month)}-${pad(plain.day)} ${pad(plain.hour)}:${pad(plain.minute)}:${pad(plain.second)}+00`;
}

function canonicalEndpoint(value: string): string {
  const instant = parseInstant(value);
  return instant === undefined ? value.trim() : formatInstant(instant);
}

function parseInstant(value: string): ZoneInstant | undefined {
  const text = normalizeInstantText(value);
  try {
    return zones().Instant.from(text);
  } catch {
    return undefined;
  }
}

function normalizeInstantText(value: string): string {
  let text = value.trim().replace(" ", "T");
  if (/[+-]\d{2}$/.test(text)) text = `${text}:00`;
  if (/[+-]\d{2}\d{2}$/.test(text)) {
    text = `${text.slice(0, -2)}:${text.slice(-2)}`;
  }
  if (!text.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(text)) text = `${text}Z`;
  return text;
}

function sameEndpoint(left: PartitionEndpoint, right: PartitionEndpoint): boolean {
  const [a, b] = [endpointParts(left), endpointParts(right)];
  return a.length === b.length && a.every((part, index) => sameValue(part, b[index]));
}

function sameValue(
  left: PartitionEndpointValue,
  right: PartitionEndpointValue | undefined,
): boolean {
  if (right === undefined || typeof left !== typeof right) return false;
  if (typeof left !== "string" || typeof right !== "string") {
    return typeof left !== "string" && typeof right !== "string" && left.keyword === right.keyword;
  }
  if (left === right) return true;
  const a = parseInstant(left);
  const b = parseInstant(right);
  if (a !== undefined && b !== undefined) return a.epochMilliseconds === b.epochMilliseconds;
  return left.trim() === right.trim();
}

function parseSpan(value: string): ZoneSpan | undefined {
  const match = /^(\d+)\s+(year|years|quarter|quarters|month|months|week|weeks|day|days)$/.exec(
    value.trim(),
  );
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const count = Number(match[1]);
  const unit = match[2];
  if (unit.startsWith("year")) return { years: count };
  if (unit.startsWith("quarter")) return { months: count * 3 };
  if (unit.startsWith("month")) return { months: count };
  if (unit.startsWith("week")) return { weeks: count };
  return { days: count };
}

function numericSpan(value: string): bigint | undefined {
  const match = /^(\d+)$/.exec(value.trim());
  return match?.[1] === undefined ? undefined : BigInt(match[1]);
}

function sqlLiteral(value: string, dataType: string): string {
  return isIntegerType(dataType) && typedText(dataType, value) === value
    ? value
    : quoteLiteral(value);
}

function isoWeek(date: ZoneDate): { readonly year: number; readonly week: number } {
  const thursday = date.add({ days: 4 - date.dayOfWeek });
  const jan4 = zones().PlainDate.from({ year: thursday.year, month: 1, day: 4 });
  const monday = jan4.subtract({ days: jan4.dayOfWeek - 1 });
  const days = thursday.since(monday, { largestUnit: "days" }).days;
  return { year: thursday.year, week: Math.floor(days / 7) + 1 };
}

/** A partition suffix is letters, digits, and underscores, so a name can be built from it. `2026_01` is one. */
export const PARTITION_SUFFIX = /^[A-Za-z0-9_]+$/;

export function isTimestamptz(dataType: string): boolean {
  return (
    dataType === "timestamptz" ||
    dataType.startsWith("timestamptz(") ||
    dataType === "timestamp with time zone"
  );
}

function isTime(dataType: string): boolean {
  return (
    dataType === "date" ||
    isTimestamptz(dataType) ||
    dataType === "timestamp" ||
    dataType.startsWith("timestamp(")
  );
}

/** Whether the column type is `int2`, `int4`, `int8`, or one of their other names. */
export function isIntegerType(dataType: string): boolean {
  return INTEGER_WIDTH.has(dataType);
}

function hasOffset(value: string): boolean {
  const text = value.trim();
  return /[T ]/.test(text) && /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text);
}

function sameColumns(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function sameList(left: readonly (string | null)[], right: readonly (string | null)[]): boolean {
  if (left.length !== right.length) return false;
  // A text value and a real NULL stay apart: only text carries the prefix.
  const keys = (list: readonly (string | null)[]) =>
    list.map((value) => (value === null ? "n" : `s${value}`)).sort();
  const sortedRight = keys(right);
  return keys(left).every((value, index) => value === sortedRight[index]);
}

function keyList(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  return [];
}

function record(value: unknown, where: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    refuse(`${where} must be an object.`, "Pass an object.");
  }
  return value as Readonly<Record<string, unknown>>;
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0) {
    refuse(`${where} must be text.`, "Pass a string.");
  }
  return value;
}

function splitSqlList(value: string): readonly string[] {
  const parts: string[] = [];
  let start = 0;
  let index = 0;
  while (index <= value.length) {
    const done = index === value.length;
    if (!done) {
      const skip = literalEnd(value, index);
      if (skip > index) {
        index = skip;
        continue;
      }
    }
    const char = value[index];
    if (done || char === "," || /\s/.test(char ?? "")) {
      const item = value.slice(start, index).trim();
      if (item.length > 0) parts.push(item);
      start = index + 1;
    }
    if (done) break;
    index += 1;
  }
  return parts;
}

function unquoteSql(value: string): string {
  const trimmed = value.trim();
  if (isEscapeString(trimmed, 0)) {
    const span = takeQuoted(trimmed, 2, true);
    return unescapeLiteral(trimmed.slice(2, Math.max(2, span.index - 1)), true);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return unescapeLiteral(trimmed.slice(1, -1), false);
  }
  return trimmed;
}

/** One-character `E'...'` escapes. Anything else keeps the character after the backslash. */
const ESCAPE: Readonly<Record<string, string>> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  "\\": "\\",
  "'": "'",
};

/** The characters inside a SQL string. `''` is one quote. An escape string also reads backslashes. */
function unescapeLiteral(body: string, escape: boolean): string {
  let out = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "'" && body[index + 1] === "'") {
      out += "'";
      index += 1;
      continue;
    }
    if (escape && char === "\\") {
      const next = body[index + 1];
      if (next === undefined) break;
      out += ESCAPE[next] ?? next;
      index += 1;
      continue;
    }
    out += char ?? "";
  }
  return out;
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function refuse(message: string, fix: string): never {
  throw new OkmError("OKM1932", message, { kind: "invalid", fix: { summary: fix } });
}

/** One constraint of one relation, as a set key. */
export function relationConstraint(schema: string, relation: string, name: string): string {
  return JSON.stringify([schema, relation, name]);
}
