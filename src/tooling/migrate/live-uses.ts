/**
 * What the objects of a live database use, read from `pg_depend`.
 *
 * A schema records its links from the author's handles. A live catalog has only printed text, so
 * `okm push`, which plans from one, asks PostgreSQL what each default, check, index, generated
 * column, view, and `begin atomic` body refers to. Without it a function is dropped before the
 * default that calls it.
 */

import { identityKey } from "../../contracts/catalog/identity-key.js";
import { normaliseEdges } from "../../contracts/catalog/object.js";
import type { Catalog, CatalogObject, ObjectIdentity } from "../../contracts/catalog/types.js";
import { FUNCTION_ARG_TYPES, type CatalogQuery } from "../../dialects/pg/introspect.js";
import { cellText } from "../../dialects/pg/view/depend.js";
import { canonicalTypeName } from "../../dialects/type-name.js";

/** One row per link: the object, by kind, schema, table, and name, and the function or view. */
const LIVE_USES = `
  with owner as (
    select 'pg_attrdef'::regclass as classid, d.oid, 'column' as kind, c.relnamespace as nsp,
      c.relname as parent, a.attname as name, '' as args
    from pg_attrdef d
    join pg_class c on c.oid = d.adrelid
    join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
    union all
    select 'pg_constraint'::regclass, k.oid, 'constraint', c.relnamespace, c.relname, k.conname, ''
    from pg_constraint k join pg_class c on c.oid = k.conrelid
    union all
    select 'pg_class'::regclass, x.oid, 'index', c.relnamespace, c.relname, x.relname, ''
    from pg_index i join pg_class x on x.oid = i.indexrelid join pg_class c on c.oid = i.indrelid
    union all
    select 'pg_rewrite'::regclass, r.oid, 'view', c.relnamespace, '', c.relname, ''
    from pg_rewrite r join pg_class c on c.oid = r.ev_class and c.relkind in ('v', 'm')
    union all
    select 'pg_proc'::regclass, p.oid, 'function', p.pronamespace, '', p.proname, ${FUNCTION_ARG_TYPES}
    from pg_proc p where p.prosrc = ''
  ), used as (
    select 'pg_proc'::regclass as classid, p.oid, 'function' as kind, p.pronamespace as nsp,
      p.proname as name, ${FUNCTION_ARG_TYPES} as args
    from pg_proc p
    union all
    select 'pg_class'::regclass, c.oid, 'view', c.relnamespace, c.relname, ''
    from pg_class c where c.relkind in ('v', 'm')
  )
  select distinct o.kind, n.nspname as schema, o.parent, o.name, o.args,
    u.kind as used_kind, m.nspname as used_schema, u.name as used_name, u.args as used_args
  from pg_depend d
  join owner o on o.classid = d.classid and o.oid = d.objid
  join used u on u.classid = d.refclassid and u.oid = d.refobjid
  join pg_namespace n on n.oid = o.nsp
  join pg_namespace m on m.oid = u.nsp
  where n.nspname = any(string_to_array($1, E'\\x1f'))
    and m.nspname = any(string_to_array($1, E'\\x1f'))
`;

/**
 * `source` with `uses` on each object that refers to a function or a view of the catalog.
 *
 * @param runner - Database connection
 * @param source - Catalog read from that database
 * @param schemas - Schemas it was read from
 */
export async function withLiveUses(
  runner: CatalogQuery,
  source: Catalog,
  schemas: readonly string[],
): Promise<Catalog> {
  if (!source.objects.some((object) => kindOf(object.kind) !== undefined)) return source;
  const rows = await runner.query(LIVE_USES, [schemas.join("\u001f")]);
  if (rows.length === 0) return source;
  const byPlace = new Map<string, ObjectIdentity[]>();
  for (const object of source.objects) {
    if (kindOf(object.kind) === undefined) continue;
    const key = placeOf(object);
    byPlace.set(key, [...(byPlace.get(key) ?? []), object.identity]);
  }
  const used = new Map<string, ObjectIdentity[]>();
  for (const row of rows) {
    const cell = (name: string): string => cellText(row[name]);
    const targets = byPlace.get(
      placeKey(
        cell("used_kind"),
        cell("used_schema"),
        "",
        cell("used_name"),
        signature(cell("used_args").split("|")),
      ),
    );
    if (targets === undefined) continue;
    const key = placeKey(
      cell("kind"),
      cell("schema"),
      cell("parent"),
      cell("name"),
      signature(cell("args").split("|")),
    );
    used.set(key, [...(used.get(key) ?? []), ...targets]);
  }
  return {
    version: source.version,
    objects: source.objects.map((object) => {
      const found = used.get(placeOf(object));
      if (found === undefined) return object;
      const held = new Set(object.dependencies.map((edge) => identityKey(edge.target)));
      held.add(identityKey(object.identity));
      const targets = found.filter((identity) => !held.has(identityKey(identity)));
      return targets.length === 0 ? object : { ...object, uses: normaliseEdges(targets) };
    }),
  };
}

/** The kind the query names an object by, for one that can be used. */
function kindOf(kind: CatalogObject["kind"]): string | undefined {
  if (kind === "function") return kind;
  return kind === "view" || kind === "materializedView" ? "view" : undefined;
}

function placeOf(object: CatalogObject): string {
  const { identity } = object;
  if ("parent" in identity) {
    const { namespace, name } = identity.parent;
    const schema = namespace.form === "static" ? namespace.name : "";
    return placeKey(object.kind, schema, name, identity.name, "");
  }
  if (
    identity.kind !== "function" &&
    identity.kind !== "view" &&
    identity.kind !== "materializedView"
  ) {
    return "";
  }
  const { namespace, name } = identity;
  const schema = namespace.form === "static" ? namespace.name : "";
  const args = identity.kind === "function" ? signature(identity.argTypes) : "";
  return placeKey(kindOf(identity.kind) ?? "", schema, "", name, args);
}

function placeKey(
  kind: string,
  schema: string,
  parent: string,
  name: string,
  args: string,
): string {
  return [kind, schema, parent, name, args].join("\u0000");
}

/**
 * Argument types as one overload is told from another. The server prints a type with the schema
 * and quotes the reading path needs, and the catalog may store it without.
 */
export function signature(types: readonly string[]): string {
  return types
    .filter((type) => type.length > 0)
    .map((type) => canonicalTypeName(type.slice(type.lastIndexOf(".") + 1).replaceAll('"', "")))
    .join("|");
}
