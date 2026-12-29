/**
 * Which declared functions, views, and tables an object's SQL names.
 *
 * The catalog stores printed text. The `sql` template, the expression, or the callback the author
 * wrote still holds the handles, and `noteSources` keeps it beside the object until every object
 * exists. This file reads the handles and records them as `uses`, so a plan can create a function
 * before the table that calls it. It never matches text.
 *
 * Loaded with the catalog compiler, not by a query.
 */

import { identityKey, staticNamespace } from "../../contracts/catalog/identity.js";
import { normaliseEdges } from "../../contracts/catalog/object.js";
import type { CatalogObject, ObjectIdentity } from "../../contracts/catalog/types.js";
import { isExpr, nodeOf } from "./expr/brand.js";
import { callMark, sourcesOf, type CallMark } from "./fn/call-mark.js";
import { isSqlText, sqlParts } from "./sql-text.js";
import { isColumnHandle } from "./handles.js";
import type { AnyTable } from "./table.js";

/** The parts of an `fn()` handle that name the routine. A procedure is an object, a function a callable. */
type RoutineHandle = Pick<CallMark, "schema" | "name" | "argTypes">;

/** Everything one walk met. */
type Met = {
  readonly routines: RoutineHandle[];
  readonly views: ObjectIdentity[];
  readonly tables: AnyTable[];
};

/**
 * Adds `uses` to each object whose source names a declared function, view, or table.
 *
 * A handle the schema does not declare is left out: the text may name something the database
 * already has. An edge the object already holds as a dependency is not repeated.
 *
 * @param objects - Every object of the schema
 * @returns The same list, with the linked objects replaced
 */
export function linkUses(objects: readonly CatalogObject[]): readonly CatalogObject[] {
  let declared: ReadonlyMap<string, ObjectIdentity> | undefined;
  return objects.map((object) => {
    const sources = sourcesOf(object);
    if (sources.length === 0) return object;
    const met: Met = { routines: [], views: [], tables: [] };
    walk(sources, met, new Set());
    if (met.routines.length + met.views.length + met.tables.length === 0) return object;
    declared ??= new Map(objects.map((item) => [identityKey(item.identity), item.identity]));
    const held = new Set(object.dependencies.map((edge) => identityKey(edge.target)));
    held.add(identityKey(object.identity));
    const targets: ObjectIdentity[] = [];
    const add = (identity: ObjectIdentity): void => {
      const key = identityKey(identity);
      const found = declared?.get(key);
      if (found !== undefined && !held.has(key)) targets.push(found);
    };
    for (const item of met.routines) {
      add({
        kind: "function",
        namespace: staticNamespace(item.schema),
        name: item.name,
        argTypes: item.argTypes,
      });
    }
    for (const item of met.views) add(item);
    // A column, a constraint, and an index sit on their table. Only a routine or a view reads one.
    if (
      object.kind === "function" ||
      object.kind === "view" ||
      object.kind === "materializedView"
    ) {
      for (const item of met.tables) {
        for (const made of objects) {
          if (made.kind === "table" && made.provenance.name === item.name) add(made.identity);
        }
      }
    }
    return targets.length === 0 ? object : { ...object, uses: normaliseEdges(targets) };
  });
}

/**
 * The identity of a `view()` or `materializedView()` value.
 *
 * @param value - Any value
 * @returns The identity, or `undefined` when `value` is not a view declaration
 */
export function viewIdentity(value: unknown): ObjectIdentity | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const view = value as {
    readonly "~kind"?: unknown;
    readonly "~schema"?: unknown;
    readonly name?: unknown;
  };
  const kind = view["~kind"];
  if (kind !== "view" && kind !== "materialized") return undefined;
  if (typeof view.name !== "string" || typeof view["~schema"] !== "string") return undefined;
  return {
    kind: kind === "view" ? "view" : "materializedView",
    namespace: staticNamespace(view["~schema"]),
    name: view.name,
  };
}

/** Whether a value is a `table()`. */
export function isAnyTable(value: object): value is AnyTable {
  return "name" in value && typeof value.name === "string" && "columns" in value;
}

/** The routine an `fn()` handle declares. */
function routineOf(value: object): RoutineHandle | undefined {
  const handle = value as Partial<RoutineHandle> & { readonly contribute?: unknown };
  return typeof handle.contribute === "function" &&
    typeof handle.name === "string" &&
    typeof handle.schema === "string" &&
    Array.isArray(handle.argTypes)
    ? (handle as RoutineHandle)
    : undefined;
}

function walk(value: unknown, met: Met, seen: Set<object>): void {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  const routine = routineOf(value);
  if (routine !== undefined) {
    met.routines.push(routine);
    return;
  }
  if (typeof value === "function") return;
  const view = viewIdentity(value);
  if (view !== undefined) {
    met.views.push(view);
    return;
  }
  if (isAnyTable(value)) {
    met.tables.push(value);
    return;
  }
  const call = callMark(value);
  if (call !== undefined) {
    met.routines.push(call);
    walk(call.args, met, seen);
    return;
  }
  if (isSqlText(value)) {
    walk(sqlParts(value)?.values, met, seen);
    return;
  }
  if (isExpr(value)) {
    walk(nodeOf(value), met, seen);
    return;
  }
  if (isColumnHandle(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) walk(item, met, seen);
    return;
  }
  // A where object, an operator, an expression node, a call argument, or a captured statement.
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return;
  }
  const { k, mark } = value as { readonly k?: unknown; readonly mark?: CallMark };
  if (k === "call" && mark !== undefined) {
    met.routines.push(mark);
    walk(mark.args, met, seen);
    return;
  }
  for (const item of Object.values(value)) walk(item, met, seen);
}
