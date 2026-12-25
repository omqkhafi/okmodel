/**
 * Column dependencies of a view, read from `pg_depend`.
 *
 * Postgres records them on the view's rewrite rule. The edge is column
 * granularity when that column is a catalog object.
 */

import { identityKey } from "../../../contracts/catalog/identity.js";
import type { CatalogObject, Namespace, ObjectIdentity } from "../../../contracts/catalog/types.js";

/**
 * Reads a query cell as text.
 *
 * @param value - A driver cell
 * @returns The string, or empty when the cell is not a scalar
 */
export function cellText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

/**
 * `pg_depend` rows for views and materialized views in one schema.
 *
 * `$1` is the concrete schema name. `refobjsubid > 0` keeps column edges. `schema` is where the
 * table or view a row reads lives.
 */
export const VIEW_DEPENDENCIES = `
  select v.relname as view, t.relname as table, a.attname as column, tn.nspname as schema
  from pg_depend d
  join pg_rewrite r on r.oid = d.objid and d.classid = 'pg_rewrite'::regclass
  join pg_class v on v.oid = r.ev_class
  join pg_class t on t.oid = d.refobjid and d.refclassid = 'pg_class'::regclass
  join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
  join pg_namespace n on n.oid = v.relnamespace
  join pg_namespace tn on tn.oid = t.relnamespace
  where n.nspname = $1
    and v.relkind in ('v', 'm')
    and d.refobjsubid > 0
    and v.oid <> t.oid
    and t.relkind in ('r', 'p', 'v', 'm')
`;

/**
 * Turns dependency rows into edges that exist in `objects`.
 *
 * A table column becomes a column edge. A view that is itself a catalog
 * object becomes an object edge. Anything else is omitted: the catalog
 * refuses an edge whose target is missing.
 *
 * @param rows - Rows from {@link VIEW_DEPENDENCIES}
 * @param namespaceOf - Logical namespace stored on an edge into the Postgres schema it is given
 * @param objects - Catalog the edges must point into
 * @returns Edges keyed by view name
 */
export function viewDependencyEdges(
  rows: readonly Readonly<Record<string, unknown>>[],
  namespaceOf: (schema: string) => Namespace,
  objects: readonly CatalogObject[],
): Map<string, ObjectIdentity[]> {
  const keys = new Set(objects.map((object) => identityKey(object.identity)));
  const byView = new Map<string, ObjectIdentity[]>();
  for (const row of rows) {
    const view = cellText(row.view);
    const table = cellText(row.table);
    const column = cellText(row.column);
    if (view.length === 0 || table.length === 0 || column.length === 0) continue;
    const namespace = namespaceOf(cellText(row.schema));
    const columnEdge: ObjectIdentity = {
      kind: "column",
      parent: { namespace, name: table },
      name: column,
    };
    const columnKey = identityKey(columnEdge);
    let edge: ObjectIdentity = columnEdge;
    if (!keys.has(columnKey)) {
      const viewEdge = objectEdge(namespace, table, objects);
      if (viewEdge === undefined) continue;
      edge = viewEdge;
    }
    const list = byView.get(view) ?? [];
    list.push(edge);
    byView.set(view, list);
  }
  return byView;
}

function objectEdge(
  namespace: Namespace,
  name: string,
  objects: readonly CatalogObject[],
): ObjectIdentity | undefined {
  for (const object of objects) {
    if (object.kind !== "view" && object.kind !== "materializedView") continue;
    if (object.identity.name !== name) continue;
    if (object.identity.namespace.form !== "static" || namespace.form !== "static") continue;
    if (object.identity.namespace.name !== namespace.name) continue;
    return object.identity;
  }
  return undefined;
}
