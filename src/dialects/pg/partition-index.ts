/**
 * SQL for an index of a table that is already partitioned.
 *
 * PostgreSQL builds and drops no index concurrently on a partitioned table. So the parent index is
 * made with `on only`, which builds nothing and leaves it invalid, each leaf partition gets its own
 * concurrent build, and `attach partition` joins them. The last attach makes the parent valid. A
 * sub-partitioned table goes the same way one level down. This module is not on the query path.
 */

import { fitIdentifier } from "../../contracts/catalog/identifier.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import type { Catalog, IndexObject, TableObject } from "../../contracts/catalog/types.js";
import { livePartitionKey, type LivePartition, type LivePartitions } from "../ddl.js";
import { createIndexSql, qualify } from "./ddl.js";
import { childName } from "./partition-compile.js";
import type { PartitionStatement } from "./partition-sql.js";
import { quoteIdent } from "./quote.js";

const SHARE = "SHARE";
const SHARE_UPDATE = "SHARE UPDATE EXCLUSIVE";

/**
 * The name a parent's index, key, or foreign key takes on one partition. Two long names stay apart.
 *
 * @param partition - Partition name
 * @param name - The name on the parent
 */
export function partName(partition: string, name: string): string {
  return fitIdentifier(`${partition}_${name}`);
}

/** The partitions a table declares, as a tree with no index on it. */
function declaredTree(table: TableObject): LivePartition {
  const bare = (name: string, parts?: readonly LivePartition[]): LivePartition => ({
    name,
    partitioned: parts !== undefined,
    parts: parts ?? [],
    indexes: [],
  });
  const below = (parent: string, partition: TableObject["definition"]["partition"]) =>
    (partition?.children ?? []).map((child): LivePartition => {
      const name = childName(parent, child.suffix);
      return bare(name, child.sub === undefined ? undefined : below(name, child.sub));
    });
  return bare(table.identity.name, below(table.identity.name, table.definition.partition));
}

/** `live`, with the declared partitions that the same plan attaches before the index. */
function withDeclared(live: LivePartition, declared: LivePartition): LivePartition {
  const names = new Set(live.parts.map((part) => part.name));
  return {
    ...live,
    parts: [
      ...live.parts.map((part) => {
        const same = declared.parts.find((item) => item.name === part.name);
        return same === undefined ? part : withDeclared(part, same);
      }),
      ...declared.parts.filter((part) => !names.has(part.name)),
    ],
  };
}

/** The index with another name, on another relation. */
function indexOn(index: IndexObject, relation: string, name: string): IndexObject {
  const { identity } = index;
  return {
    ...index,
    identity: { ...identity, name, parent: { ...identity.parent, name: relation } },
  };
}

function onOnly(index: IndexObject, schema: string): PartitionStatement {
  const on = ` on ${qualify(schema, index.identity.parent.name)}`;
  return {
    sql: createIndexSql(index, schema).replace(on, () => ` on only${on.slice(" on".length)}`),
    kind: "create-index",
    lock: SHARE,
  };
}

/**
 * Builds the index on every partition and attaches each one.
 *
 * With `live`, the partitions are the ones the database has, declared or not, and what an
 * interrupted build left is used: a parent index that is there is not created again, a child index
 * that is attached is left alone, and one that is valid and not attached is attached. A child index
 * of that name that is invalid, or that belongs to another definition, is dropped first. Without
 * `resume` the parent index is new, and an old one of that name is already dropped by the plan.
 *
 * A table whose partitions another tool owns has no names to work on. With no `live`, one plain
 * `create index` builds all of it and is marked `blocking`.
 *
 * @param table - Declared partitioned table
 * @param index - Declared index
 * @param schema - Concrete schema of the table
 * @param live - The table as the database has it, for a plan of one database
 * @param resume - Whether the parent index that `live` has is the declared one, not finished
 * @returns The statements in run order. Empty when every partition has its index attached
 */
export function partitionedIndexStatements(
  table: TableObject,
  index: IndexObject,
  schema: string,
  live?: LivePartition,
  resume = false,
): readonly PartitionStatement[] {
  if (table.definition.partition?.ownership === "external" && live === undefined) {
    return [
      {
        sql: createIndexSql(index, schema),
        kind: "create-index",
        lock: SHARE,
        weight: "blocking",
      },
    ];
  }
  const { name } = index.identity;
  if (live !== undefined && resume) {
    const held = live.indexes.find((item) => item.name === name);
    return buildBelow(index, schema, live, name, held?.body);
  }
  const declared = declaredTree(table);
  const tree = live === undefined ? declared : withDeclared(withoutIndex(live, name), declared);
  return [onOnly(index, schema), ...buildBelow(index, schema, tree, name, undefined)];
}

/** The tree after `drop index`, which also drops every index attached below. */
function withoutIndex(relation: LivePartition, name: string): LivePartition {
  const gone = new Set(
    relation.indexes.flatMap((item) =>
      item.name === name || item.parent === name ? [item.name] : [],
    ),
  );
  return {
    ...relation,
    indexes: relation.indexes.filter((item) => !gone.has(item.name)),
    parts: relation.parts.map((part) => {
      const below = part.indexes.find((item) => item.parent !== undefined && gone.has(item.parent));
      return below === undefined ? part : withoutIndex(part, below.name);
    }),
  };
}

function buildBelow(
  index: IndexObject,
  schema: string,
  relation: LivePartition,
  parentIndex: string,
  body: string | undefined,
): readonly PartitionStatement[] {
  return relation.parts.flatMap((part): readonly PartitionStatement[] => {
    const attached = part.indexes.find((item) => item.parent === parentIndex);
    if (attached !== undefined) return buildBelow(index, schema, part, attached.name, body);
    const own = partName(part.name, index.identity.name);
    const left = part.indexes.find((item) => item.name === own && item.parent === undefined);
    // The index of a sub-partitioned table is invalid until its own partitions are attached.
    const usable = left !== undefined && left.body === body && (left.valid || part.partitioned);
    const steps: PartitionStatement[] = [];
    if (left !== undefined && !usable) {
      steps.push(
        part.partitioned
          ? dropPartitionedIndex(schema, own)
          : {
              sql: `drop index concurrently ${qualify(schema, own)}`,
              kind: "drop-index",
              lock: SHARE_UPDATE,
              transactional: false,
            },
      );
    }
    const next = indexOn(index, part.name, own);
    if (part.partitioned) {
      if (!usable) steps.push(onOnly(next, schema));
      steps.push(...buildBelow(index, schema, part, own, usable ? body : undefined));
    } else if (!usable) {
      steps.push({
        sql: createIndexSql(next, schema).replace(" index ", " index concurrently "),
        kind: "create-index",
        lock: SHARE_UPDATE,
        transactional: false,
      });
    }
    steps.push({
      sql: `alter index ${qualify(schema, parentIndex)} attach partition ${qualify(schema, own)}`,
      kind: "attach-partition",
      lock: SHARE_UPDATE,
    });
    return steps;
  });
}

/**
 * Drops the index of a partitioned table, and with it the index of every partition.
 *
 * PostgreSQL has no concurrent form of it. The statement reads no row, and takes its lock on the
 * table and on each partition.
 *
 * @param schema - Concrete schema
 * @param name - The index on the parent
 * @param ifExists - Whether a database without the index passes
 */
export function dropPartitionedIndex(
  schema: string,
  name: string,
  ifExists = false,
): PartitionStatement {
  return {
    sql: `drop index ${ifExists ? "if exists " : ""}${qualify(schema, name)}`,
    kind: "drop-index",
    lock: "ACCESS EXCLUSIVE",
  };
}

/**
 * Renames an index of a partitioned table, and the index each declared partition got with it.
 *
 * The old names are then free for a later index. A partition attached later has an index PostgreSQL
 * named, so each of these passes when there is none.
 *
 * @param table - Declared partitioned table
 * @param schema - Concrete schema
 * @param from - Index name now
 * @param to - Index name after
 */
export function partitionIndexRenames(
  table: TableObject,
  schema: string,
  from: string,
  to: string,
): readonly PartitionStatement[] {
  if (table.definition.partition?.ownership === "external") return [];
  const below = (relation: LivePartition): readonly PartitionStatement[] =>
    relation.parts.flatMap((part) => [
      {
        sql: `alter index if exists ${qualify(schema, partName(part.name, from))} rename to ${quoteIdent(partName(part.name, to))}`,
        kind: "rename-index" as const,
        lock: SHARE_UPDATE,
      },
      ...below(part),
    ]);
  return below(declaredTree(table));
}

/**
 * The declared indexes of partitioned tables that a build left invalid in one database.
 *
 * @param catalog - Declared catalog
 * @param live - Partitioned tables of the database
 * @param homeOf - Concrete schema of a table
 * @returns Each index with its table and what the database has of it
 */
export function unfinishedIndexes(
  catalog: Catalog,
  live: LivePartitions,
  homeOf: (table: TableObject) => string,
): readonly {
  readonly table: TableObject;
  readonly index: IndexObject;
  readonly schema: string;
  readonly live: LivePartition;
}[] {
  return catalog.objects.flatMap((table) => {
    if (table.kind !== "table" || table.definition.partition === undefined) return [];
    const schema = homeOf(table);
    const held = live.get(livePartitionKey(schema, table.identity.name));
    if (held === undefined) return [];
    const invalid = new Set(held.indexes.flatMap((item) => (item.valid ? [] : [item.name])));
    return catalog.objects.flatMap((index) =>
      index.kind === "index" &&
      identityKey({ kind: "table", ...index.identity.parent }) === identityKey(table.identity) &&
      invalid.has(index.identity.name)
        ? [{ table, index, schema, live: held }]
        : [],
    );
  });
}
