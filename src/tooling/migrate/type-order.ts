/**
 * Where a plan creates and drops types, by what needs them.
 *
 * A type needs other types, the extensions it is built from, and the functions
 * its domain check or `subtype_diff` calls. A new type exists before the first
 * statement that names it. A removed one stays until nothing uses it. A plan
 * whose order already holds is left as it is.
 */

import { isComposite } from "../../contracts/catalog/composite.js";
import { isDomain } from "../../contracts/catalog/enum.js";
import { identityKey } from "../../contracts/catalog/identity.js";
import { isRange } from "../../contracts/catalog/range.js";
import type { CatalogObject } from "../../contracts/catalog/types.js";
import type { TypeHome } from "../../dialects/ddl.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { escapeRegExp } from "./escape-regexp.js";

/** Writes each cast to a type of `types` with the type's schema. */
type Qualify = (sql: string, types: TypeHome) => string;

const ARRAY_TAIL = /(?:\[\])+$/;

/** What another object can need: a type, an extension, or a function. */
function namedNeed(
  target: CatalogObject,
): target is CatalogObject & { readonly kind: "type" | "extension" | "function" } {
  return target.kind === "type" || target.kind === "extension" || target.kind === "function";
}

/**
 * Whether `object` needs `target`: a type, an extension, or a function.
 *
 * @param object - The object that may need it
 * @param target - A type, an extension, or a function
 * @param schema - Schema the plan writes types in
 * @param qualify - The dialect's cast qualifier
 */
export function needs(
  object: CatalogObject,
  target: CatalogObject,
  schema: string,
  qualify: Qualify,
): boolean {
  if (object === target || !namedNeed(target)) return false;
  const name = target.identity.name;
  const edge = object.dependencies.some(
    (item) =>
      item.target.kind === target.kind && "name" in item.target && item.target.name === name,
  );
  if (edge) return true;
  // Neither a domain check nor a range records an edge for what it calls or casts to.
  if (target.kind === "function") return object.kind === "type" && calls(object, name);
  if (target.kind !== "type") return false;
  const names = new Set([name]);
  if (isRange(target.definition)) names.add(target.definition.multirange);
  return mentions(object.definition, { schema, names }, qualify);
}

/**
 * Items in an order where each follows the ones it needs. The given order is
 * kept wherever nothing asks for another.
 *
 * @param items - Items in the order they would otherwise run
 * @param requires - Whether the first needs the second before it
 */
export function neededFirst<T>(items: readonly T[], requires: (item: T, other: T) => boolean): T[] {
  const ordered: T[] = [];
  const seen = new Set<T>();
  const visit = (item: T): void => {
    // Also ends a cycle, which the server reports when the statement runs.
    if (seen.has(item)) return;
    seen.add(item);
    for (const other of items) if (requires(item, other)) visit(other);
    ordered.push(item);
  };
  for (const item of items) visit(item);
  return ordered;
}

/**
 * The functions of `functions` that a type of `types` calls, and the functions
 * of the same list that those declare.
 */
export function functionsFor(
  types: readonly CatalogObject[],
  functions: readonly CatalogObject[],
  schema: string,
  qualify: Qualify,
): ReadonlySet<CatalogObject> {
  const found = new Set<CatalogObject>();
  const visit = (object: CatalogObject): void => {
    for (const item of functions) {
      if (found.has(item) || !needs(object, item, schema, qualify)) continue;
      found.add(item);
      visit(item);
    }
  };
  for (const type of types) visit(type);
  return found;
}

/**
 * Removed objects that something still uses when the removals would run.
 *
 * @param removed - Types, extensions, and functions the plan drops
 * @param users - Objects the plan changes only later
 * @returns Those a user needs, and everything those need in turn
 */
export function stillUsed(
  removed: readonly CatalogObject[],
  users: readonly CatalogObject[],
  schema: string,
  qualify: Qualify,
): ReadonlySet<string> {
  const held = new Set<CatalogObject>();
  const hold = (user: CatalogObject): void => {
    for (const item of removed) {
      if (held.has(item) || !needs(user, item, schema, qualify)) continue;
      held.add(item);
      hold(item);
    }
  };
  for (const user of users) hold(user);
  return new Set([...held].map((object) => identityKey(object.identity)));
}

/**
 * Whether a statement names a new type, or a type of a new extension.
 *
 * @param sql - A statement with its casts qualified
 * @param created - The new type or extension
 * @param objects - The next catalog, which says what an extension's types are
 * @param schema - Schema the plan writes types in
 */
export function namesCreated(
  sql: string,
  created: CatalogObject,
  objects: readonly CatalogObject[],
  schema: string,
): boolean {
  if (created.kind === "type") {
    const names = [created.identity.name];
    if (isRange(created.definition)) names.push(created.definition.multirange);
    return names.some((name) => sql.includes(`${quoteIdent(schema)}.${quoteIdent(name)}`));
  }
  if (created.kind !== "extension") return false;
  return extensionTypes(created.identity.name, objects).some((type) =>
    new RegExp(`(?<![\\w."])${escapeRegExp(type)}(?![\\w"])`).test(sql),
  );
}

/** The types of one extension that the catalog writes. */
function extensionTypes(extension: string, objects: readonly CatalogObject[]): readonly string[] {
  const found = new Set<string>();
  for (const object of objects) {
    if (
      !object.dependencies.some(
        (edge) => edge.target.kind === "extension" && edge.target.name === extension,
      )
    ) {
      continue;
    }
    if (object.kind === "column") found.add(object.definition.dataType.replace(ARRAY_TAIL, ""));
    if (object.kind !== "type") continue;
    if (isDomain(object.definition)) found.add(object.definition.base.replace(ARRAY_TAIL, ""));
    if (!isComposite(object.definition)) continue;
    for (const field of object.definition.fields) {
      found.add(field.dataType.replace(ARRAY_TAIL, ""));
    }
  }
  return [...found];
}

/** Whether a domain check or `subtype_diff` calls the function. */
function calls(object: CatalogObject & { readonly kind: "type" }, name: string): boolean {
  const definition = object.definition;
  if (isRange(definition)) {
    const diff = definition.subtypeDiff;
    return diff !== undefined && diff.split(".").at(-1)?.replaceAll('"', "") === name;
  }
  if (!isDomain(definition)) return false;
  return new RegExp(`(?<![\\w"])"?${escapeRegExp(name)}"?\\s*\\(`).test(definition.check);
}

/** Whether a stored type or a cast anywhere in a definition is one of `types`. */
function mentions(value: unknown, types: TypeHome, qualify: Qualify, key = ""): boolean {
  if (typeof value === "string") {
    if (key === "dataType" || key === "base" || key === "subtype") {
      return types.names.has(value.replace(ARRAY_TAIL, ""));
    }
    if (!value.includes("::")) return false;
    const text = qualify(value, types);
    return [...types.names].some((name) =>
      text.includes(`${quoteIdent(types.schema)}.${quoteIdent(name)}`),
    );
  }
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([next, item]) => mentions(item, types, qualify, next));
}
