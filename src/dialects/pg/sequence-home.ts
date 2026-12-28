/**
 * Which schema a sequence lives in, and how a `nextval()` default names it.
 *
 * A sequence that one column uses belongs to that column and lives in its table's schema:
 * PostgreSQL only lets a column own a sequence of its own schema. A sequence that several
 * columns use, or none, stays in the catalog schema, whatever their tables declare. A counter
 * series follows the same rule. The default names a schema only when the table or the sequence
 * is outside the catalog schema, so a catalog that declares no table namespace keeps its text.
 */

import type { CatalogObject, ColumnObject } from "../../contracts/catalog/types.js";
import { quoteLiteral } from "./quote.js";

const NEXTVAL = /^nextval\('(?:(?:"(?:[^"]|"")*"|\w+)\.)?"?(\w+)"?'::regclass\)$/;

/** The sequence a default draws from, without its schema, or `undefined` for any other default. */
export function nextvalName(expression: string | undefined): string | undefined {
  return expression === undefined ? undefined : NEXTVAL.exec(expression)?.[1];
}

/**
 * The default that draws from a sequence.
 *
 * @param name - Sequence name
 * @param schema - Schema to name. Left out when the table and the sequence are in the catalog schema
 * @returns The expression as PostgreSQL prints it
 */
export function nextvalDefault(name: string, schema?: string): string {
  if (schema === undefined) return `nextval(${quoteLiteral(name)}::regclass)`;
  const prefix = /^[a-z_][a-z0-9_]*$/.test(schema) ? schema : `"${schema.replaceAll('"', '""')}"`;
  return `nextval(${quoteLiteral(`${prefix}.${name}`)}::regclass)`;
}

/** Sequence name to the columns whose default draws from it, in catalog order. */
export function sequenceUsers(
  objects: readonly CatalogObject[],
): ReadonlyMap<string, readonly ColumnObject[]> {
  const users = new Map<string, ColumnObject[]>();
  for (const object of objects) {
    if (object.kind !== "column") continue;
    const name = nextvalName(object.definition.defaultExpression);
    if (name === undefined) continue;
    const held = users.get(name);
    if (held === undefined) users.set(name, [object]);
    else held.push(object);
  }
  return users;
}

/** A column with another default expression. */
export function withDefault(column: ColumnObject, defaultExpression: string): ColumnObject {
  if (column.definition.defaultExpression === defaultExpression) return column;
  return { ...column, definition: { ...column.definition, defaultExpression } };
}

/**
 * Rewrites every `nextval()` default for the schemas its table and sequence are in now.
 *
 * External columns are the owner's and stay as declared.
 *
 * @param objects - Catalog objects with their final identities
 * @param base - The catalog schema
 * @returns `objects` when no text changes
 */
export function qualifyDefaults(
  objects: readonly CatalogObject[],
  base: string,
): readonly CatalogObject[] {
  // A database can hold one name in several schemas, each owned by its own table.
  const homes = new Map<string, Set<string>>();
  for (const object of objects) {
    if (object.kind === "sequence" && object.identity.namespace.form === "static") {
      const held = homes.get(object.identity.name) ?? new Set<string>();
      homes.set(object.identity.name, held.add(object.identity.namespace.name));
    }
  }
  let changed = false;
  const next = objects.map((object) => {
    if (object.kind !== "column" || object.owner === "external") return object;
    const name = nextvalName(object.definition.defaultExpression);
    const held = name === undefined ? undefined : homes.get(name);
    const parent = object.identity.parent.namespace;
    if (name === undefined || held === undefined || parent.form !== "static") return object;
    const home = held.has(parent.name) ? parent.name : [...held].at(-1)!;
    const bare = home === base && parent.name === base;
    const column = withDefault(object, nextvalDefault(name, bare ? undefined : home));
    if (column !== object) changed = true;
    return column;
  });
  return changed ? next : objects;
}
