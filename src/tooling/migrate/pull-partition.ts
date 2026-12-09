/**
 * What `okm pull` writes for a partitioned table, and what it says it left out.
 *
 * A pull never guesses. A managed rule is written only when expanding it now gives the live
 * children and no others. Any other range or list is written as the explicit map, with the bounds
 * as the server holds them. An expression key is written as `okmodel/expr` code when it is a form
 * that builds, and a sub-partition is written as the nested map. A key that is not such a form is
 * written as a plain table, and a sub-partition that cannot be written leaves the table's children
 * external. The report names each one. Nothing is dropped silently.
 */

import type {
  CatalogObject,
  ColumnObject,
  PartitionBound,
  PartitionChild,
  PartitionEndpoint,
  TableObject,
  TablePartition,
} from "../../contracts/catalog/types.js";
import {
  isIntegerType,
  isTimestamptz,
  PARTITION_SUFFIX,
  pullRule,
} from "../../dialects/pg/partition-compile.js";
import type { CatalogQuery } from "../../dialects/pg/introspect.js";
import type { PullCount } from "./pull-emit.js";
import { keyCode, type KeyColumns } from "./pull-key-expr.js";

/** What the catalog cannot say about one partitioned table. */
export type PartitionFacts = {
  /** The key as the server prints it, such as `RANGE (lower(name))`. */
  readonly key: string;
  /** A child, or a child of a child, is not named after its parent and a suffix. */
  readonly foreign: boolean;
};

const FACTS = `
  select c.relname as name,
    pg_get_partkeydef(c.oid) as key,
    (
      exists (
        select 1 from pg_inherits i join pg_class k on k.oid = i.inhrelid
        where i.inhparent = c.oid and left(k.relname, length(c.relname) + 1) <> c.relname || '_'
      )
      or exists (
        select 1 from pg_inherits i join pg_class k on k.oid = i.inhrelid
        join pg_inherits j on j.inhparent = k.oid join pg_class g on g.oid = j.inhrelid
        where i.inhparent = c.oid and left(g.relname, length(k.relname) + 1) <> k.relname || '_'
      )
    )::text as foreign_name
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_partitioned_table pt on pt.partrelid = c.oid
  where n.nspname = $1 and c.relkind = 'p'
    and not exists (select 1 from pg_inherits i where i.inhrelid = c.oid)
`;

/**
 * Reads the partition facts the catalog does not hold.
 *
 * @param query - Introspection connection
 * @param schemas - Concrete schema names being pulled
 * @returns Facts by table name, for each partitioned table
 */
export async function readPartitionFacts(
  query: CatalogQuery,
  schemas: readonly string[],
): Promise<ReadonlyMap<string, PartitionFacts>> {
  const facts = new Map<string, PartitionFacts>();
  for (const schema of schemas) {
    for (const row of await query.query(FACTS, [schema])) {
      facts.set(String(row.name), {
        key: String(row.key),
        foreign: row.foreign_name === "true",
      });
    }
  }
  return facts;
}

/** The columns of one table as the key reader asks for them: SQL name to field name and type. */
function resolver(
  columns: readonly ColumnObject[],
  fields: ReadonlyMap<string, string>,
): KeyColumns {
  return (sql) => {
    const column = columns.find((item) => item.identity.name === sql);
    return column === undefined
      ? undefined
      : { field: fields.get(sql) ?? sql, type: column.definition.dataType };
  };
}

/** A key as the file spells it, the `okmodel/expr` helpers it needs, and the type of each key part. */
type WrittenKey = {
  readonly key: string;
  readonly helpers: readonly string[];
  readonly types: readonly string[];
};

function writeKey(
  partition: TablePartition,
  columns: readonly ColumnObject[],
  fields: ReadonlyMap<string, string>,
): WrittenKey | undefined {
  if (partition.expression !== undefined) {
    const code = keyCode(partition.expression, resolver(columns, fields));
    return code === undefined
      ? undefined
      : { key: code.code, helpers: code.helpers, types: [code.type ?? "unknown"] };
  }
  const names = partition.columns.map((name) => JSON.stringify(fields.get(name) ?? name));
  return {
    key: names.length === 1 ? (names[0] ?? "") : `[${names.join(", ")}]`,
    helpers: [],
    types: partition.columns.map(
      (name) =>
        columns.find((column) => column.identity.name === name)?.definition.dataType ?? "text",
    ),
  };
}

/** Why a sub-partition cannot be written as the nested map, or `undefined` when it can. */
function subRefusal(
  top: TablePartition,
  child: PartitionChild,
  columns: readonly ColumnObject[],
): string | undefined {
  const sub = child.sub;
  if (sub === undefined) return undefined;
  const where = `sub-partition ${child.suffix} by ${sub.method} (${sub.expression ?? sub.columns.join(", ")})`;
  if (top.method === "hash") return `${where} under a hash table`;
  if (sub.method === "hash") return `hash ${where}`;
  if (sub.ownership === "external" || (sub.children ?? []).length === 0) return `empty ${where}`;
  if (writeKey(sub, columns, new Map()) === undefined) return `${where}, its key is not buildable`;
  if ((sub.children ?? []).some((grand) => !PARTITION_SUFFIX.test(grand.suffix) || grand.sub)) {
    return `${where} with a child that is not a plain suffix`;
  }
  return undefined;
}

/** The option lines of one table, the `okmodel/expr` helpers they use, and what they leave out. */
export type PartitionOptions = {
  readonly lines: readonly string[];
  readonly helpers: readonly string[];
  /** What the lines do not say, one line each. */
  readonly left: readonly string[];
};

const NONE: PartitionOptions = { lines: [], helpers: [], left: [] };

/**
 * The `partition` and `partitions` lines of one table.
 *
 * @param table - Table from introspection
 * @param columns - Columns of the table
 * @param fields - SQL column name to the field name the file uses
 * @param fact - Facts for this table, when the database has any
 * @returns Option lines, or none for a plain table
 */
export function partitionOptions(
  table: TableObject,
  columns: readonly ColumnObject[],
  fields: ReadonlyMap<string, string>,
  fact: PartitionFacts | undefined,
): PartitionOptions {
  const partition = table.definition.partition;
  if (partition === undefined) return NONE;
  const name = table.identity.name;
  const top = writeKey(partition, columns, fields);
  if (top === undefined) {
    // The server keeps the partitions and `okm check` leaves them alone: the file stays plain.
    return {
      lines: [],
      helpers: [],
      left: [
        `${name}: partition by ${fact?.key ?? partition.expression ?? ""}, written as a plain table`,
      ],
    };
  }
  const by = JSON.stringify(partition.method);
  const children = partition.children ?? [];
  const external = (note: string, left: readonly string[] = []): PartitionOptions => ({
    lines: [
      ...(note.length > 0 ? [`    // ${note}`] : []),
      `    partition: partition({ by: ${by}, key: ${top.key}, children: "external" }),`,
    ],
    helpers: top.helpers,
    left,
  });
  if (partition.ownership === "external" || children.length === 0) return external("");
  const refused = children
    .map((child) => subRefusal(partition, child, columns))
    .find((reason) => reason !== undefined);
  if (refused !== undefined) {
    return external("A sub-partition is not written as a map, so the children stay external.", [
      `${name}: ${refused}, children written as external`,
    ]);
  }
  if (partition.method === "hash") {
    const hash = children.find((child) => child.bound.kind === "hash");
    const count =
      partition.count ?? (hash?.bound.kind === "hash" ? hash.bound.modulus : children.length);
    return {
      lines: [
        `    partition: partition({ by: "hash", key: ${top.key}, modulus: ${String(count)} }),`,
      ],
      helpers: top.helpers,
      left: [],
    };
  }
  // A child that is not `{table}_{suffix}` cannot be named by `partitions`. Another tool owns it.
  if (fact?.foreign === true || children.some((child) => !PARTITION_SUFFIX.test(child.suffix))) {
    return external(
      "A child name is not the table name and a suffix, so partitions cannot name the children.",
    );
  }
  const keyed = partition.expression === undefined;
  const rule =
    keyed && partition.method === "range" && children.every((child) => child.sub === undefined)
      ? pullRule(children, top.types[0] ?? "")
      : undefined;
  if (rule !== undefined) {
    const at = rule.at === undefined ? "" : `, timeZone: ${JSON.stringify(rule.at)}`;
    return {
      lines: [
        `    // Confirm timeZone: every bound is UTC midnight. ahead counts the children after the current period.`,
        `    partition: partition({ by: ${by}, key: ${top.key}, width: ${JSON.stringify(rule.every)}, origin: ${JSON.stringify(rule.from)}, ahead: ${String(rule.ahead)}${at} }),`,
      ],
      helpers: top.helpers,
      left: [],
    };
  }
  const helpers = new Set(top.helpers);
  const lines = [
    `    partition: partition({ by: ${by}, key: ${top.key}${atText(partition, top.types)} }),`,
    "    partitions: {",
  ];
  for (const child of children) {
    const sub = child.sub;
    if (sub === undefined) {
      lines.push(`      ${keyOf(child.suffix)}: ${boundOption(child.bound, top.types)},`);
      continue;
    }
    const inner = writeKey(sub, columns, fields);
    if (inner === undefined) continue;
    for (const helper of inner.helpers) helpers.add(helper);
    lines.push(
      `      ${keyOf(child.suffix)}: {`,
      `        ${boundFields(child.bound, top.types)},`,
      `        partition: partition({ by: ${JSON.stringify(sub.method)}, key: ${inner.key}${atText(sub, inner.types)} }),`,
      "        partitions: {",
    );
    for (const grand of sub.children ?? []) {
      lines.push(`          ${keyOf(grand.suffix)}: ${boundOption(grand.bound, inner.types)},`);
    }
    lines.push("        },", "      },");
  }
  lines.push("    },");
  return { lines, helpers: [...helpers].sort(), left: [] };
}

/** Bounds are stored as UTC instants. A timestamptz range key needs `timeZone`, and it does not move a bound. */
function atText(partition: TablePartition, types: readonly string[]): string {
  return partition.method === "range" && isTimestamptz(types[0] ?? "") ? `, timeZone: "UTC"` : "";
}

/**
 * The report entry for what pull left out of partitioned tables.
 *
 * @param facts - From {@link readPartitionFacts}
 * @param objects - Objects of the catalog the files are written from
 * @returns An entry with one item for each, or none when nothing was left out
 */
export function partitionCounts(
  facts: ReadonlyMap<string, PartitionFacts>,
  objects: readonly CatalogObject[],
): readonly PullCount[] {
  const items: string[] = [];
  const tables = objects.filter(
    (object): object is TableObject =>
      object.kind === "table" && object.definition.partition !== undefined,
  );
  for (const table of tables.sort((left, right) =>
    left.identity.name < right.identity.name ? -1 : 1,
  )) {
    const name = table.identity.name;
    const columns = objects.filter(
      (object): object is ColumnObject =>
        object.kind === "column" && object.identity.parent.name === name,
    );
    items.push(...partitionOptions(table, columns, new Map(), facts.get(name)).left);
  }
  return items.length === 0
    ? []
    : [
        {
          kind: "partition",
          count: items.length,
          reason: "not imported: written as the server keeps it",
          items,
        },
      ];
}

/** Whether a partition option line needs the sentinels imported. */
export function usesSentinels(lines: readonly string[]): boolean {
  return lines.some((line) => /\b(?:MINVALUE|MAXVALUE)\b/.test(line));
}

function keyOf(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && name !== "__proto__"
    ? name
    : JSON.stringify(name);
}

function boundOption(bound: PartitionBound, types: readonly string[]): string {
  return `{ ${boundFields(bound, types)} }`;
}

/** The fields of a bound option, without the braces, so a sub-partition can add its own. */
function boundFields(bound: PartitionBound, types: readonly string[]): string {
  if (bound.kind === "default") return "default: true";
  if (bound.kind === "list") {
    return `in: [${bound.values.map((value) => (value === null ? "null" : valueText(value, types[0] ?? ""))).join(", ")}]`;
  }
  if (bound.kind === "hash") {
    return `modulus: ${String(bound.modulus)}, remainder: ${String(bound.remainder)}`;
  }
  return `from: ${endpointText(bound.from, types)}, to: ${endpointText(bound.to, types)}`;
}

function endpointText(endpoint: PartitionEndpoint, types: readonly string[]): string {
  if (typeof endpoint === "string") return valueText(endpoint, types[0] ?? "");
  const parts = endpoint.map((part, index) =>
    typeof part === "string" ? valueText(part, types[index] ?? "") : part.keyword,
  );
  return parts.length === 1 ? (parts[0] ?? "") : `[${parts.join(", ")}]`;
}

/** An integer key is a number, or a bigint past the safe range. A boolean key is `true` or `false`. Every other value is text. */
function valueText(value: string, type: string): string {
  if (type === "boolean" && (value === "true" || value === "false")) return value;
  if (!isIntegerType(type) || !/^-?\d+$/.test(value)) return JSON.stringify(value);
  return Number.isSafeInteger(Number(value)) ? value : `${value}n`;
}
