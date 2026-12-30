/**
 * What reads a column that changes type, or that is made again.
 *
 * PostgreSQL refuses to change the type of a column that a policy, a generated column, a trigger,
 * a view, or a `begin atomic` routine reads, and refuses to drop one they read. Each of these is
 * dropped before the change and created again after it, and so is what depends on them in turn.
 *
 * The catalog links a typed policy to its column. SQL text has no link, so it is searched too, the
 * same with a target and without one. A wrong match only drops and creates an object again.
 */

import { OkmError } from "../../contracts/error.js";
import { identityKey, identityLabel } from "../../contracts/catalog/identity.js";
import type { DeclaredRename } from "../../contracts/catalog/rename.js";
import type { CatalogObject, ColumnObject, DependencyEdge } from "../../contracts/catalog/types.js";
import { canonicalTypeName } from "../../dialects/type-name.js";
import { escapeRegExp } from "./escape-regexp.js";
import { mentions } from "./generated-rebuild.js";
import { namesIdentifier } from "./names-identifier.js";

type ColumnChange = { readonly before: ColumnObject; readonly after: ColumnObject };

/** What the planner knows when the readers are looked for. `alters` to `createKeys` are changed. */
export type ReaderRequest = {
  readonly alters: ColumnChange[];
  /** Generated columns that one statement drops and adds. One that reads a changed column leaves. */
  readonly rebuilds: ColumnChange[];
  readonly beforeBy: ReadonlyMap<string, CatalogObject>;
  readonly afterBy: ReadonlyMap<string, CatalogObject>;
  readonly dropKeys: Set<string>;
  readonly createKeys: Set<string>;
  readonly renames: readonly DeclaredRename[];
  /** Whether the plan may not drop or create this object. */
  readonly unmanaged: (object: CatalogObject) => boolean;
};

/** The objects that read a changed column, directly or through another reader. */
export type ColumnReaders = {
  /** Their keys. Their drops run before the change, not where a drop would wait. */
  readonly keys: ReadonlySet<string>;
  /** Columns whose default calls a routine that is dropped, as they are applied. */
  readonly defaults: readonly ColumnObject[];
};

/** A changed column, or a routine or view that is dropped and created again. */
type Target = {
  readonly object: CatalogObject;
  /** Its name, and the one SQL text still holds when the plan renames it. */
  readonly names: readonly string[];
  /** Names of the table of a column. */
  readonly tables: readonly string[];
};

/**
 * Finds the readers, and adds each one that stays in the schema to the drops and the creates.
 *
 * A generated column among them is made again, so it leaves `alters` and `rebuilds`.
 *
 * @param request - The sides of the plan and what it changes so far
 * @returns The readers
 */
export function columnReaders(request: ReaderRequest): ColumnReaders {
  const { alters, rebuilds, beforeBy, afterBy, dropKeys, createKeys } = request;
  const targets = new Map<string, Target>();
  const target = (key: string, object: CatalogObject): void => {
    targets.set(key, targetOf(object, request.renames));
  };
  const made = new Set<string>();
  for (const change of alters) {
    if (!changesType(change)) continue;
    const key = identityKey(change.after.identity);
    const previous = beforeBy.get(key);
    if (previous !== undefined) target(key, previous);
    // PostgreSQL takes no `using` for a generated column, so one that changes type is made again.
    if (change.after.definition.generated !== undefined) made.add(key);
  }
  for (const key of createKeys) {
    const previous = beforeBy.get(key);
    // A generated column that is made again, as for its own change of type, is dropped too.
    if (previous?.kind === "column" && dropKeys.has(key)) target(key, previous);
  }
  const keys = new Set<string>(made);
  const defaults = new Map<string, ColumnObject>();
  // Only what a column change leads to is a reader. A routine recreated for its own change keeps
  // the refusals the planner already has.
  if (targets.size === 0) return { keys, defaults: [] };
  for (let grew = true; grew;) {
    grew = false;
    for (const [key, object] of beforeBy) {
      if (keys.has(key)) continue;
      const hit = [...targets].find(([other, item]) => other !== key && reads(object, item));
      if (hit === undefined) continue;
      if (object.kind === "column" && object.definition.generated === undefined) {
        defaults.set(key, object);
        continue;
      }
      if (request.unmanaged(object)) {
        const read = hit[1].object;
        throw new OkmError(
          "OKM1821",
          `${identityLabel(object.identity)} reads ${identityLabel(read.identity)}, which this plan changes, and okm does not manage it.`,
          {
            fix: {
              summary: `Drop ${identityLabel(object.identity)} before this migration and create it again after it, or declare it in the schema.`,
            },
          },
        );
      }
      keys.add(key);
      grew = true;
      if (afterBy.has(key)) {
        dropKeys.add(key);
        createKeys.add(key);
      }
      if (object.kind === "column" || object.kind === "function" || isView(object)) {
        target(key, object);
      }
    }
  }
  for (const list of [alters, rebuilds]) {
    for (let at = list.length - 1; at >= 0; at -= 1) {
      const change = list[at]!;
      const key = identityKey(change.after.identity);
      if (!keys.has(key)) continue;
      list.splice(at, 1);
      dropKeys.add(key);
      createKeys.add(key);
    }
  }
  return {
    keys,
    defaults: [...defaults].flatMap(([key, column]) =>
      afterBy.has(key) && !dropKeys.has(key) ? [column] : [],
    ),
  };
}

/** Whether a change writes `set data type`, which PostgreSQL refuses under a reader. */
function changesType(change: ColumnChange): boolean {
  const { before, after } = change;
  return (
    canonicalTypeName(before.definition.dataType) !==
      canonicalTypeName(after.definition.dataType) ||
    before.definition.collation !== after.definition.collation
  );
}

function targetOf(object: CatalogObject, renames: readonly DeclaredRename[]): Target {
  const { identity } = object;
  const table = "parent" in identity ? identity.parent.name : undefined;
  const tables = table === undefined ? [] : [table];
  const name = "name" in identity ? identity.name : "";
  const names = [name];
  for (const rename of renames) {
    if (rename.kind === "table" && rename.to === table) tables.push(rename.from);
    if (rename.kind === "column" && rename.to === name && rename.table === table) {
      names.push(rename.from);
    }
  }
  return { object, names, tables };
}

/** The kinds whose links PostgreSQL holds against a drop or a type change. */
const HOLDS: ReadonlySet<CatalogObject["kind"]> = new Set([
  "policy",
  "column",
  "trigger",
  "eventTrigger",
  "function",
  "view",
  "materializedView",
  "constraint",
  "index",
]);

/** Whether an object, as it is applied, reads a target. */
function reads(object: CatalogObject, target: Target): boolean {
  const column = target.object.kind === "column";
  const identity = identityKey(target.object.identity);
  const linked = (edges: readonly DependencyEdge[] | undefined): boolean =>
    edges?.some((edge) => identityKey(edge.target) === identity) === true;
  const own =
    "parent" in object.identity && target.tables.includes(object.identity.parent.name) && column;
  const names = (text: string | undefined): boolean => {
    if (text === undefined) return false;
    if (target.object.kind === "function") return calls(text, target.names);
    return target.names.some((name) => mentions(text, name));
  };
  /** Text that reaches a column only by naming its table. */
  const reachesThroughTable = (text: string | undefined): boolean =>
    text !== undefined && (!column || target.tables.some((name) => namesIdentifier(text, name)));
  const anywhere = (text: string | undefined): boolean => reachesThroughTable(text) && names(text);
  // PostgreSQL holds no other function body, and it rebuilds an index or a constraint itself
  // when a column changes type.
  if (object.kind === "function" && object.definition.atomic !== true) return false;
  if (column && (object.kind === "constraint" || object.kind === "index")) return false;
  if (HOLDS.has(object.kind) && (linked(object.dependencies) || linked(object.uses))) return true;
  switch (object.kind) {
    case "policy": {
      const { expression, check } = object.definition;
      return [expression, check].some((text) => (own ? names(text) : anywhere(text)));
    }
    case "column": {
      const { generated, defaultExpression } = object.definition;
      if (column) return own && names(generated?.expression);
      return names(generated?.expression ?? defaultExpression);
    }
    case "trigger": {
      const { updateOf, when } = object.definition;
      if (!column) return false;
      return own && (updateOf?.some((name) => target.names.includes(name)) === true || names(when));
    }
    case "function": {
      const { body } = object.definition;
      // `*` and an insert without a column list read every column of the table.
      return reachesThroughTable(body) && (names(body) || (column && everyColumn(body)));
    }
    case "view":
    case "materializedView": {
      const { query } = object.definition;
      return reachesThroughTable(query) && (names(query) || (column && everyColumn(query)));
    }
    case "constraint": {
      const { expression, exclusion } = object.definition;
      return [expression, ...(exclusion?.map((item) => item.expression) ?? [])].some(names);
    }
    case "index": {
      const { expression, predicate, elements } = object.definition;
      return [expression, predicate, ...(elements?.map((item) => item.expression) ?? [])].some(
        names,
      );
    }
    default:
      return false;
  }
}

function calls(text: string, names: readonly string[]): boolean {
  return names.some((name) => new RegExp(`(?<![\\w$])${escapeRegExp(name)}"?\\s*\\(`).test(text));
}

function everyColumn(sql: string | undefined): boolean {
  if (sql === undefined) return false;
  return /(?:\bselect\s+|[.,]\s*)\*/i.test(sql) || /\binsert\s+into\s+[\w$".]+\s+(?!\()/i.test(sql);
}

function isView(object: CatalogObject): boolean {
  return object.kind === "view" || object.kind === "materializedView";
}
