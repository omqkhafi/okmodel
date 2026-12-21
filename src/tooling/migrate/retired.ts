/**
 * Partition children that `keep` detached and OKM retains on purpose.
 *
 * `okm partitions maintain` writes one `retired:<child>` row to `okm_meta`
 * before it detaches a child with `retain.then: "detach"`. The detached table
 * is then an object OKM knows about, not drift: `check` and `push` leave it
 * out, `maintain` does not create it again, and `generate` counts it as
 * present. A table of the same name with no row is an ordinary difference.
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
import { childName } from "../../dialects/pg/partition-compile.js";
import { omitTables } from "./managed.js";

/** One detached child OKM keeps. */
type RetiredChild = {
  /** SQL name of the detached table. */
  readonly name: string;
  /** SQL name of the parent it left. */
  readonly parent: string;
  /** Bound it held, as `pg_get_expr` printed it. */
  readonly bound: string;
};

const PREFIX = "retired:";

/** Runs one statement and returns its rows. */
type Run = (text: string) => Promise<readonly Record<string, string | null>[]>;

/**
 * The statement that records a child as retired.
 *
 * It runs before the detach, so a detach that fails halfway leaves a child
 * that is still attached and recorded. The next `maintain` detaches it.
 *
 * @param schema - Catalog schema that holds `okm_meta`
 * @param child - The child about to be detached
 * @returns One `INSERT` that keeps an existing row
 */
export function retireStatement(schema: string, child: RetiredChild): string {
  return `insert into ${qualify(schema, "okm_meta")} (id, catalog_hash, migration_id) values (${quoteLiteral(`${PREFIX}${child.name}`)}, ${quoteLiteral(child.bound)}, ${quoteLiteral(child.parent)}) on conflict (id) do nothing`;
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
  run: Run,
  namespaces: readonly string[],
): Promise<readonly RetiredChild[]> {
  const found: RetiredChild[] = [];
  for (const schema of namespaces) {
    const meta = qualify(schema, "okm_meta");
    // The column too: a table of that name that is not a ledger is not read.
    const present = await run(
      `select 1 as ok from pg_attribute where attrelid = to_regclass(${quoteLiteral(meta)}) and attname = 'migration_id' and not attisdropped`,
    );
    if (present.length === 0) continue;
    const rows = await run(
      `select id, catalog_hash, migration_id from ${meta} where id like 'retired:%' order by id`,
    );
    for (const row of rows) {
      found.push({
        name: (row.id ?? "").slice(PREFIX.length),
        bound: row.catalog_hash ?? "",
        parent: row.migration_id ?? "",
      });
    }
  }
  return found;
}

/**
 * Leaves the retained children out of a live and a declared catalog.
 *
 * The live side loses each recorded table that is a standalone table now.
 * The declared side loses the retired names from its partition children, so
 * a child that `keep` detached is not a missing child.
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
