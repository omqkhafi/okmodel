/**
 * A stored generated column whose new expression cannot be set in place.
 *
 * PostgreSQL 15 and 16 have no `set expression`, so the column is dropped and
 * added again in one `alter table`. It holds nothing of its own: the server
 * computes every value again. The drop takes the column's indexes and its own
 * constraints with it. Where the catalog names the column, the plan leaves their
 * drop to that statement. Where only SQL text does, it drops them before it. The
 * declared ones are created again.
 */

import { identityKey } from "../../contracts/catalog/identity.js";
import type {
  CatalogObject,
  ColumnObject,
  ConstraintObject,
  IndexObject,
} from "../../contracts/catalog/types.js";
import { foldSqlWords } from "../../dialects/sql-scan.js";
import { sqlIdentifiers } from "./sql-lex.js";

/**
 * Whether a stored generated column has to be created again for its new expression.
 *
 * A change of type or collation is not this: it keeps the drop and the add.
 *
 * @param before - Column already applied
 * @param after - Column the plan must reach
 * @returns `true` when only the values of the column change
 */
export function rebuildsGenerated(before: ColumnObject, after: ColumnObject): boolean {
  const left = before.definition.generated;
  const right = after.definition.generated;
  return (
    left?.stored === true &&
    right?.stored === true &&
    left.expression !== right.expression &&
    before.definition.dataType === after.definition.dataType &&
    before.definition.collation === after.definition.collation
  );
}

/** What a rebuild does to the other objects of the plan. */
export type RebuildDependents = {
  /** Indexes and constraints the catalog says the statement removes. The plan does not drop them. */
  readonly removed: ReadonlySet<string>;
  /** Every index and constraint that leaves and, when declared, comes back. */
  readonly replaced: ReadonlySet<string>;
};

/**
 * Marks what reads a rebuilt column: each is dropped, and created when it is declared.
 *
 * The drop is left to the statement only where the catalog names the column. A
 * match in SQL text can be wrong either way, so that object is dropped before the
 * statement, which is right whether it reads the column or not. A foreign key
 * keeps its own drop and create: the statement cannot remove one that another
 * table holds on the column.
 *
 * @param columns - Columns that are rebuilt, as they are after the plan
 * @param beforeBy - Objects already applied, by identity key
 * @param afterBy - Objects the plan must reach, by identity key
 * @param dropKeys - Objects the plan drops. Added to
 * @param createKeys - Objects the plan creates. Added to
 * @returns What the statement removes and what is replaced
 */
export function rebuildDependents(
  columns: readonly ColumnObject[],
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  dropKeys: Set<string>,
  createKeys: Set<string>,
): RebuildDependents {
  const removed = new Set<string>();
  const replaced = new Set<string>();
  if (columns.length === 0) return { removed, replaced };
  for (const [key, object] of beforeBy) {
    if (object.kind !== "index" && object.kind !== "constraint") continue;
    const named = columns.some((column) => names(object, column));
    if (!named && !columns.some((column) => mentioned(object, column))) continue;
    dropKeys.add(key);
    replaced.add(key);
    if (afterBy.has(key)) createKeys.add(key);
    const foreign = object.kind === "constraint" && object.definition.references !== undefined;
    if (named && !foreign) removed.add(key);
  }
  return { removed, replaced };
}

function onTableOf(object: IndexObject | ConstraintObject, column: ColumnObject): boolean {
  const table = identityKey({ kind: "table", ...column.identity.parent });
  return identityKey({ kind: "table", ...object.identity.parent }) === table;
}

/** Whether the catalog names the column: a key, a covering column, or a foreign key's target. */
function names(object: IndexObject | ConstraintObject, column: ColumnObject): boolean {
  const { name, parent } = column.identity;
  if (object.kind === "index") {
    const { columns, include, elements } = object.definition;
    return (
      onTableOf(object, column) &&
      (columns.includes(name) ||
        (include?.includes(name) ?? false) ||
        (elements?.some((element) => element.column === name) ?? false))
    );
  }
  const { columns, exclusion, references } = object.definition;
  if (
    references !== undefined &&
    identityKey({ kind: "table", ...references.parent }) ===
      identityKey({ kind: "table", ...parent }) &&
    references.columns.includes(name)
  ) {
    return true;
  }
  return (
    onTableOf(object, column) &&
    (columns.includes(name) || (exclusion?.some((element) => element.column === name) ?? false))
  );
}

/** Whether an expression or a predicate of the object names the column. */
function mentioned(object: IndexObject | ConstraintObject, column: ColumnObject): boolean {
  if (!onTableOf(object, column)) return false;
  const texts =
    object.kind === "index"
      ? [
          object.definition.expression,
          object.definition.predicate,
          ...(object.definition.elements ?? []).map((element) => element.expression),
        ]
      : [
          object.definition.expression,
          ...(object.definition.exclusion ?? []).map((element) => element.expression),
        ];
  return texts.some((text) => mentions(text, column.identity.name));
}

/** The field of `extract(<field> from ...)`, which is a keyword and not a column. */
const EXTRACT_FIELD = /(\bextract\s*\(\s*)(?:"(?:[^"]|"")*"|[a-z_]+)(?=\s+from\b)/gi;

/**
 * Whether SQL text names the column. A function of the same name, a cast to a type
 * of that name, the body of a string, and the field of `extract` are not the column.
 */
export function mentions(sql: string | undefined, column: string): boolean {
  if (sql === undefined) return false;
  const text = sql.replace(EXTRACT_FIELD, "$1");
  if (sqlIdentifiers(text).some((item) => item.quoted && item.text === column)) return true;
  // PostgreSQL takes a letter outside ASCII in an unquoted name.
  if (!/^[a-z_\u0080-\uffff][a-z0-9_$\u0080-\uffff]*$/.test(column)) return false;
  const name = column.replaceAll("$", "\\$");
  const part = "[\\w$\\u0080-\\uffff]";
  const bare = new RegExp(`(?<!${part}|::\\s*|\\bas\\s+)${name}(?!${part}|\\s*\\()`);
  return bare.test(foldSqlWords(text, { mask: true }));
}
