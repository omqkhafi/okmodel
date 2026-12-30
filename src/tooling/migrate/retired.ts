/**
 * Partition children that `retain` removed on purpose.
 *
 * `okm partitions maintain` writes one `retired:<child>` row to `okm_meta`
 * before it detaches a child, for `then: "detach"` and `then: "drop"`. The
 * child is then something OKM knows about, not drift: `check` and `push` leave
 * a detached table out and do not miss a dropped one, `maintain` does not
 * create it again, `generate` counts it as present, and apply skips the steps
 * that act on it alone (`retired-steps.ts`). A child with no row is an ordinary
 * difference.
 */

import type {
  Catalog,
  CatalogObject,
  PartitionChild,
  TableObject,
} from "../../contracts/catalog/types.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { qualify } from "../../dialects/pg/ddl.js";
import { quoteLiteral } from "../../dialects/pg/quote.js";
import { boundSql, childName, expiredSuffixes } from "../../dialects/pg/partition-compile.js";
import { omitTables } from "./managed.js";
import { tableSchema } from "./namespaces.js";

/** One child `retain` removed. */
export type RetiredChild = {
  /** SQL name of the child. */
  readonly name: string;
  /** SQL name of the parent it left. */
  readonly parent: string;
  /** Bound it held, as `pg_get_expr` printed it. */
  readonly bound: string;
  /** `then: "drop"` detaches this child and has not dropped its table yet. */
  readonly dropping?: boolean;
};

const PREFIX = "retired:";

/** Before the bound in the row of a child whose table is still to be dropped. */
const DROPPING = "drop: ";

/** Runs one statement and returns its rows. Each query here reads one column, `row`. */
export type RetiredRun = (text: string) => Promise<readonly Record<string, string | null>[]>;

/**
 * {@link RetiredRun} on a connection that returns rows as arrays.
 *
 * @param execute - Runs one statement
 */
export function wireRun(
  execute: (text: string) => Promise<readonly (readonly unknown[])[]>,
): RetiredRun {
  return async (text) =>
    (await execute(text)).map(([row]) => ({ row: typeof row === "string" ? row : null }));
}

/**
 * The statement that records a child as retired.
 *
 * It runs before the detach, so a detach that fails halfway leaves a child
 * that is still attached and recorded. The next `maintain` detaches it. A child
 * to drop is recorded as `dropping`, and once more without it in the transaction
 * that drops its table, so a table given that name later is never dropped.
 *
 * @param schema - Catalog schema that holds `okm_meta`
 * @param child - The child about to be detached or dropped
 * @returns One `INSERT` that replaces an existing row
 */
export function retireStatement(schema: string, child: RetiredChild): string {
  return `insert into ${qualify(schema, "okm_meta")} (id, catalog_hash, migration_id) values (${quoteLiteral(`${PREFIX}${child.name}`)}, ${quoteLiteral(`${child.dropping === true ? DROPPING : ""}${child.bound}`)}, ${quoteLiteral(child.parent)}) on conflict (id) do update set catalog_hash = excluded.catalog_hash, migration_id = excluded.migration_id`;
}

/**
 * Reads the recorded children.
 *
 * The catalog schema's `okm_meta` is the ledger `maintain` writes. A database that two
 * configs built also has one in a declared namespace until it is dropped, and the children it
 * recorded are still retained, so every declared namespace is read.
 *
 * @param run - Runs a statement on the target
 * @param namespaces - Schemas from {@link catalogNamespaces}
 * @returns The children, or none when no namespace has an `okm_meta`
 */
export async function readRetired(
  run: RetiredRun,
  namespaces: readonly string[],
): Promise<readonly RetiredChild[]> {
  const found: RetiredChild[] = [];
  for (const schema of namespaces) {
    const meta = qualify(schema, "okm_meta");
    // The column too: a table of that name that is not a ledger is not read.
    const present = await run(
      `select '1' as row from pg_attribute where attrelid = to_regclass(${quoteLiteral(meta)}) and attname = 'migration_id' and not attisdropped`,
    );
    if (present.length === 0) continue;
    const rows = await run(
      `select json_build_array(id, migration_id, catalog_hash)::text as row from ${meta} where id like 'retired:%' order by id`,
    );
    for (const { row } of rows) {
      const [id, parent, held] = JSON.parse(row ?? "[]") as [string, string, string];
      const dropping = held.startsWith(DROPPING);
      found.push({
        name: id.slice(PREFIX.length),
        parent,
        bound: dropping ? held.slice(DROPPING.length) : held,
        ...(dropping ? { dropping } : {}),
      });
    }
  }
  return found;
}

/** A recorded child that is not a partition of its parent now. */
export type UnattachedChild = {
  readonly schema: string;
  readonly name: string;
  /** Indexes of the detached table. Empty when the table is gone. */
  readonly indexes: readonly string[];
};

/**
 * The recorded children that left their parent, detached or dropped.
 *
 * A run of `maintain` that stopped can leave a recorded child attached. It is still a partition,
 * so it is not listed.
 *
 * @param run - Runs a statement on the target
 * @param namespaces - Schemas from {@link catalogNamespaces}
 * @returns The children, with the schema their parent is in
 */
export async function readUnattached(
  run: RetiredRun,
  namespaces: readonly string[],
): Promise<readonly UnattachedChild[]> {
  const retired = await readRetired(run, namespaces);
  if (retired.length === 0) return [];
  const wanted = quoteLiteral(
    JSON.stringify(retired.map(({ name, parent }) => ({ name, parent }))),
  );
  const rows = await run(
    `select json_build_object('schema', n.nspname, 'name', want.name, 'indexes', coalesce(
        (select json_agg(i.relname) from pg_index x join pg_class i on i.oid = x.indexrelid where x.indrelid = child.oid),
        '[]'::json))::text as row
      from json_to_recordset(${wanted}::json) as want(name text, parent text)
      join pg_class parent on parent.relname = want.parent and parent.relkind = 'p'
      join pg_namespace n on n.oid = parent.relnamespace and n.nspname in (${namespaces.map(quoteLiteral).join(", ")})
      left join pg_class child on child.relnamespace = n.oid and child.relname = want.name and child.relkind in ('r', 'p', 'f')
      where not exists (
        select 1 from pg_inherits h
        where h.inhrelid = child.oid and h.inhparent = parent.oid and not h.inhdetachpending)`,
  );
  return rows.map(({ row }) => JSON.parse(row ?? "{}") as UnattachedChild);
}

/** A declared child past `retain` that the database has no table and no row for. */
export type UnrecordedChild = RetiredChild & {
  /** `retain` of its parent drops, so `maintain` needs `--allow-protected`. */
  readonly drops: boolean;
};

/**
 * The declared children that `retain` would have removed, and nothing says it did.
 *
 * 0.12.4 dropped a child and wrote no row, and a person can drop one by hand. The database looks
 * the same after both, so this list is only named to the user, and recorded only when
 * `okm partitions maintain --record-dropped` asks for it.
 *
 * @param run - Runs a statement on the target
 * @param catalog - Declared catalog
 * @param schema - Catalog schema
 * @param retired - Recorded children
 * @returns The children, in declaration order
 */
export async function readUnrecorded(
  run: RetiredRun,
  catalog: Catalog,
  schema: string,
  retired: readonly RetiredChild[],
): Promise<readonly UnrecordedChild[]> {
  const found: UnrecordedChild[] = [];
  for (const table of catalog.objects) {
    if (table.kind !== "table") continue;
    const rule = table.definition.partition?.rule;
    if (rule?.keepFor === undefined) continue;
    const children = expectedChildren(table, retired);
    const expired = new Set(expiredSuffixes(children, rule, Date.now()));
    if (expired.size === 0) continue;
    const parent = table.identity.name;
    const home = tableSchema(catalog, table, schema);
    const names = [...expired].map((suffix) => childName(parent, suffix));
    const rows = await run(
      `select name as row from unnest(array[${names.map(quoteLiteral).join(", ")}]) as name
        where to_regclass(${quoteLiteral(qualify(home, parent))}) is not null
          and to_regclass(format('%I.%I', ${quoteLiteral(home)}, name)) is null`,
    );
    const gone = new Set(rows.map(({ row }) => row));
    for (const child of children) {
      const name = childName(parent, child.suffix);
      if (!gone.has(name)) continue;
      found.push({
        name,
        parent,
        bound: boundSql(child.bound, []),
        drops: rule.keepThen === "drop",
      });
    }
  }
  return found;
}

/** How many partitions one sentence names. */
const NAMED = 5;

/**
 * What to run when a missing partition is one `retain` dropped before OKM recorded drops.
 *
 * @param gone - Children from {@link readUnrecorded}
 * @returns One sentence pair for each parent
 */
export function unrecordedNotes(gone: readonly UnrecordedChild[]): readonly string[] {
  return [...new Set(gone.map((child) => child.parent))].map((parent) => {
    const children = gone.filter((child) => child.parent === parent);
    const more = children.length - NAMED;
    const names = children.slice(0, NAMED).map((child) => child.name);
    const flags = children[0]?.drops === true ? " --allow-protected" : "";
    return `Table ${parent} has partitions past \`retain\` that the database does not have and has no record of: ${names.join(", ")}${more > 0 ? `, and ${String(more)} more` : ""}. If okm partitions maintain dropped them, run okm partitions maintain ${parent} --record-dropped${flags}.`;
  });
}

/**
 * Leaves the retained children out of a live and a declared catalog.
 *
 * The live side loses each recorded table that is a standalone table now.
 * The declared side loses the retired names from its partition children, so
 * a child that `retain` detached or dropped is not a missing child.
 *
 * @param live - Introspected catalog
 * @param author - Declared catalog
 * @param retired - Recorded children
 * @returns Both catalogs, unchanged when nothing is recorded
 */
export function omitRetired(
  live: Catalog,
  author: Catalog,
  retired: readonly RetiredChild[],
): { readonly live: Catalog; readonly author: Catalog } {
  if (retired.length === 0) return { live, author };
  const names = new Set(retired.map((child) => child.name));
  return {
    live: omitTables(live, names),
    author: { ...author, objects: author.objects.map((object) => withoutRetired(object, retired)) },
  };
}

/**
 * The declared children of a table, less the retired ones.
 *
 * @param table - Declared table
 * @param retired - Recorded children
 * @returns The children `maintain` and `doctor` still expect to find attached
 */
export function expectedChildren(
  table: TableObject,
  retired: readonly RetiredChild[],
): readonly PartitionChild[] {
  const names = new Set(retired.map((child) => child.name));
  return (table.definition.partition?.children ?? []).filter(
    (child) => !names.has(childName(table.identity.name, child.suffix)),
  );
}

/**
 * The table with other partition children.
 *
 * @param table - A partitioned table
 * @param children - The children it should list
 * @returns A new table object. The same object when it has no partition
 */
export function withChildren(table: TableObject, children: readonly PartitionChild[]): TableObject {
  const partition = table.definition.partition;
  if (partition === undefined) return table;
  return { ...table, definition: { ...table.definition, partition: { ...partition, children } } };
}

/**
 * `before`, listing the children `after` declares for each managed partitioned table.
 *
 * `okm partitions maintain` and the window pass of `okm migrate apply` create
 * the children a rule describes outside migration SQL. A replay of the history
 * does not run them, so a check that compares a replay with the stored catalog
 * treats them as present.
 *
 * @param before - Catalog read after a replay
 * @param after - Catalog the migration stores
 * @returns A catalog whose partitioned tables list the declared children. The same object when nothing differs
 */
export function withDeclaredChildren(before: Catalog, after: Catalog): Catalog {
  const declared = new Map<string, readonly PartitionChild[]>();
  for (const object of after.objects) {
    const partition = object.kind === "table" ? object.definition.partition : undefined;
    if (partition?.children === undefined || partition.ownership === "external") continue;
    declared.set(identityKey(object.identity), partition.children);
  }
  if (declared.size === 0) return before;
  let changed = false;
  const objects = before.objects.map((object) => {
    if (object.kind !== "table" || object.definition.partition === undefined) return object;
    const children = declared.get(identityKey(object.identity));
    if (
      children === undefined ||
      children.length === object.definition.partition.children?.length
    ) {
      return object;
    }
    changed = true;
    return withChildren(object, children);
  });
  return changed ? { ...before, objects } : before;
}

function withoutRetired(object: CatalogObject, retired: readonly RetiredChild[]): CatalogObject {
  if (object.kind !== "table" || object.definition.partition?.children === undefined) return object;
  const children = expectedChildren(object, retired);
  return children.length === object.definition.partition.children.length
    ? object
    : withChildren(object, children);
}
