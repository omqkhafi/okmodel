/**
 * What `okm pull` writes for a partitioned table, and what it says it left out.
 *
 * A pull never guesses. A managed rule is written only when expanding it now gives the live
 * children and no others. Any other range or list is written as the explicit map, with the bounds
 * as the server holds them. A key that is an expression, and a child that is itself partitioned,
 * cannot be written yet: the table is written without them, and the report names each one.
 */

import type {
  ColumnObject,
  PartitionBound,
  PartitionEndpoint,
  TableObject,
} from "../../contracts/catalog/types.js";
import {
  isIntegerType,
  isTimestamptz,
  PARTITION_SUFFIX,
  pullRule,
} from "../../dialects/pg/partition-compile.js";
import type { CatalogQuery } from "../../dialects/pg/introspect.js";
import type { PullCount } from "./pull-emit.js";

/** What the catalog cannot say about one partitioned table. */
export type PartitionFacts = {
  /** The key as the server prints it, such as `RANGE (lower(name))`. */
  readonly key: string;
  /** The key holds an expression, so the catalog has no partition for the table. */
  readonly expression: boolean;
  /** A child is not named `{table}_{suffix}`, so `partitions` cannot name it. */
  readonly foreign: boolean;
  /** Children that are partitioned themselves, each as `name by key`. */
  readonly sub: readonly string[];
};

const FACTS = `
  select c.relname as name,
    pg_get_partkeydef(c.oid) as key,
    (pt.partexprs is not null)::text as expression,
    exists (
      select 1 from pg_inherits i join pg_class k on k.oid = i.inhrelid
      where i.inhparent = c.oid and left(k.relname, length(c.relname) + 1) <> c.relname || '_'
    )::text as foreign_name,
    coalesce((
      select string_agg(k.relname || ' by ' || pg_get_partkeydef(k.oid), ', ' order by k.relname)
      from pg_inherits i join pg_class k on k.oid = i.inhrelid
      where i.inhparent = c.oid and k.relkind = 'p'
    ), '') as subs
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
      const subs = typeof row.subs === "string" ? row.subs : "";
      facts.set(String(row.name), {
        key: String(row.key),
        expression: row.expression === "true",
        foreign: row.foreign_name === "true",
        sub: subs.length === 0 ? [] : subs.split(", "),
      });
    }
  }
  return facts;
}

/**
 * The report entry for what pull left out of partitioned tables.
 *
 * @param facts - From {@link readPartitionFacts}
 * @returns An entry with one item for each, or none when nothing was left out
 */
export function partitionCounts(facts: ReadonlyMap<string, PartitionFacts>): readonly PullCount[] {
  const items: string[] = [];
  for (const [name, fact] of [...facts].sort(([left], [right]) => (left < right ? -1 : 1))) {
    if (fact.expression) {
      items.push(`${name}: partition by ${fact.key}, written as a plain table`);
    }
    for (const child of fact.sub) {
      items.push(`${name}: sub-partition ${child}, written as a plain child`);
    }
  }
  return items.length === 0
    ? []
    : [
        {
          kind: "partition",
          count: items.length,
          reason: "not imported: an expression key and a sub-partition are not written yet",
          items,
        },
      ];
}

/**
 * The `partition` and `partitions` lines of one table.
 *
 * @param table - Table from introspection
 * @param key - Key columns as written in the file, as `"name"` or `["a", "b"]`
 * @param columns - Columns of the table
 * @param fact - Facts for this table, when the database has any
 * @returns Option lines, or none for a plain table
 */
export function partitionOptions(
  table: TableObject,
  key: string,
  columns: readonly ColumnObject[],
  fact: PartitionFacts | undefined,
): readonly string[] {
  const partition = table.definition.partition;
  if (partition === undefined || fact?.expression === true) return [];
  const by = JSON.stringify(partition.method);
  const children = partition.children ?? [];
  const external = (note: string): readonly string[] => [
    ...(note.length > 0 ? [`    // ${note}`] : []),
    `    partition: partition({ by: ${by}, key: ${key}, children: "external" }),`,
  ];
  if (partition.ownership === "external" || children.length === 0) return external("");
  if (partition.method === "hash") {
    const hash = children.find((child) => child.bound.kind === "hash");
    const count =
      partition.count ?? (hash?.bound.kind === "hash" ? hash.bound.modulus : children.length);
    return [`    partition: partition({ by: "hash", key: ${key}, count: ${String(count)} }),`];
  }
  // A child that is not `{table}_{suffix}` cannot be named by `partitions`. Another tool owns it.
  if (fact?.foreign === true || children.some((child) => !PARTITION_SUFFIX.test(child.suffix))) {
    return external(
      "A child name is not the table name and a suffix, so partitions cannot name the children.",
    );
  }
  const types = partition.columns.map(
    (name) =>
      columns.find((column) => column.identity.name === name)?.definition.dataType ?? "text",
  );
  const rule = partition.method === "range" ? pullRule(children, types[0] ?? "") : undefined;
  if (rule !== undefined) {
    const at = rule.at === undefined ? "" : `, at: ${JSON.stringify(rule.at)}`;
    return [
      `    // Confirm at: every bound is UTC midnight. ahead counts the children after the current period.`,
      `    partition: partition({ by: ${by}, key: ${key}, every: ${JSON.stringify(rule.every)}, from: ${JSON.stringify(rule.from)}, ahead: ${String(rule.ahead)}${at} }),`,
    ];
  }
  // Bounds are stored as UTC instants. A timestamptz key needs `at`, and it does not move a bound.
  const at = partition.method === "range" && isTimestamptz(types[0] ?? "") ? `, at: "UTC"` : "";
  const lines = [`    partition: partition({ by: ${by}, key: ${key}${at} }),`, "    partitions: {"];
  for (const child of children) {
    lines.push(`      ${keyOf(child.suffix)}: ${boundOption(child.bound, types)},`);
  }
  lines.push("    },");
  return lines;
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
  if (bound.kind === "default") return "{ default: true }";
  if (bound.kind === "list") {
    return `{ in: [${bound.values.map((value) => (value === null ? "null" : valueText(value, types[0] ?? ""))).join(", ")}] }`;
  }
  if (bound.kind === "hash") {
    return `{ modulus: ${String(bound.modulus)}, remainder: ${String(bound.remainder)} }`;
  }
  return `{ from: ${endpointText(bound.from, types)}, to: ${endpointText(bound.to, types)} }`;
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
