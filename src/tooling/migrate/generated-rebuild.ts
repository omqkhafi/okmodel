/**
 * A stored generated column whose new expression cannot be set in place.
 *
 * PostgreSQL 15 and 16 have no `set expression`, so the column is dropped and
 * added again in one `alter table`. It holds nothing of its own: the server
 * computes every value again. The drop takes the column's indexes and its own
 * constraints with it, so the plan does not drop them. It creates the declared
 * ones again.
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
  /** Indexes and constraints the statement removes. The plan does not drop them. */
  readonly removed: ReadonlySet<string>;
  /** Every index and constraint that leaves and, when declared, comes back. */
  readonly replaced: ReadonlySet<string>;
};

/**
 * Marks what reads a rebuilt column: each is dropped, and created when it is declared.
 *
 * A foreign key keeps its own drop and create. The statement cannot remove one that
 * another table holds on the column.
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
    if (!columns.some((column) => reads(object, column))) continue;
    dropKeys.add(key);
    replaced.add(key);
    if (afterBy.has(key)) createKeys.add(key);
    if (object.kind === "index" || object.definition.constraintKind !== "foreignKey") {
      removed.add(key);
    }
  }
  return { removed, replaced };
}

function reads(object: IndexObject | ConstraintObject, column: ColumnObject): boolean {
  const { name, parent } = column.identity;
  const table = identityKey({ kind: "table", ...parent });
  const own = identityKey({ kind: "table", ...object.identity.parent }) === table;
  if (object.kind === "index") {
    const definition = object.definition;
    return (
      own &&
      (definition.columns.includes(name) ||
        (definition.include?.includes(name) ?? false) ||
        (definition.elements?.some(
          (element) => element.column === name || mentions(element.expression, name),
        ) ??
          false) ||
        mentions(definition.expression, name) ||
        mentions(definition.predicate, name))
    );
  }
  const definition = object.definition;
  const target = definition.references;
  if (
    target !== undefined &&
    identityKey({ kind: "table", ...target.parent }) === table &&
    target.columns.includes(name)
  ) {
    return true;
  }
  return (
    own &&
    (definition.columns.includes(name) ||
      (definition.exclusion?.some(
        (element) => element.column === name || mentions(element.expression, name),
      ) ??
        false) ||
      mentions(definition.expression, name))
  );
}

/**
 * Whether SQL text names the column. A function of the same name, a cast to a type
 * of that name, and the body of a string are not the column.
 */
function mentions(sql: string | undefined, column: string): boolean {
  if (sql === undefined) return false;
  if (sqlIdentifiers(sql).some((item) => item.quoted && item.text === column)) return true;
  if (!/^[a-z_][a-z0-9_$]*$/.test(column)) return false;
  const name = column.replaceAll("$", "\\$");
  const bare = new RegExp(`(?<![\\w$]|::\\s*|\\bas\\s+)${name}(?![\\w$]|\\s*\\()`);
  return bare.test(foldSqlWords(sql, { mask: true }));
}
