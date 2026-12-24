/**
 * The columns a generated expression reads, from what `.generated()` recorded.
 *
 * The words of a `tsvector` can be read back from it, so the reporting role gets one only when
 * it holds every column the expression reads. Columns come from the interpolations of a `sql`
 * fragment and the `col` nodes of an `okmodel/expr` value. Literal SQL between them can name a
 * column nobody recorded, so it may hold only what reads no column: punctuation, numbers,
 * strings, casts, a few keywords, and calls of built-in functions. Anything else, and the
 * columns are unknown.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import { isExpr, nodeOf } from "../../dialects/pg/expr/brand.js";
import type { Node } from "../../dialects/pg/expr/node.js";
import { columnHandle, isColumnHandle } from "../../dialects/pg/handles.js";
import type { ColumnModel, TableModel } from "../../dialects/pg/model.js";
import { normalizeRoles, type RolesInput } from "../../dialects/pg/role/config.js";
import { columnList } from "../../dialects/pg/role/sql.js";
import { isSqlText, sqlParts, type SqlText } from "../../dialects/pg/sql-text.js";
import { warningRule, type WarningRule } from "../../runtime/warnings/catalog.js";

/** Built-ins that read only their arguments. A column cannot be followed by `(`. */
const FUNCTIONS = new Set(
  "array_to_tsvector btrim cast coalesce initcap json_to_tsvector jsonb_to_tsvector left length lower lpad ltrim md5 nullif regexp_replace replace right rpad rtrim setweight split_part strip substr substring to_tsvector translate trim ts_delete ts_filter upper".split(
    " ",
  ),
);
/** Reserved words, which PostgreSQL does not take as a bare column name. */
const KEYWORDS = new Set("and as case else end false is not null or then true when".split(" "));
const TOKEN =
  /\s+|'(?:[^']|'')*'|::|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|\d+(?:\.\d+)?|-(?!-)|\/(?!\*)|[(),|[\]+*<>=!%]/y;

/**
 * The SQL names of the columns a generated expression reads.
 *
 * @param build - Callback `.generated()` stored
 * @param columns - Every column of its table
 * @returns The names, or `undefined` when they cannot be known
 */
export function vectorSources(
  build: NonNullable<ColumnModel["vectorBuild"]>,
  columns: readonly ColumnModel[],
): readonly string[] | undefined {
  const handles = Object.fromEntries(
    columns.map((column) => [
      column.field,
      columnHandle(column.sql, { dataType: column.dataType }),
    ]),
  );
  const found = new Set<string>();
  const add = (name: string): boolean => {
    // A `col` node names a field or a SQL name, the way the printer reads it.
    const column =
      columns.find((item) => item.field === name) ?? columns.find((item) => item.sql === name);
    if (column !== undefined) found.add(column.sql);
    return column !== undefined;
  };
  const value: unknown = build(handles as never);
  const known = isSqlText(value)
    ? readText(value, add)
    : isExpr(value) && readNode(nodeOf(value), add);
  return known ? [...found].sort() : undefined;
}

function readText(value: SqlText, add: (name: string) => boolean): boolean {
  const parts = sqlParts(value);
  if (parts === undefined) return false;
  return (
    parts.strings.every(literalReadsNothing) &&
    parts.values.every((item) => {
      if (isColumnHandle(item)) return add(item.name);
      if (isSqlText(item)) return readText(item, add);
      if (typeof item === "string") return literalReadsNothing(item);
      return item === null || item === undefined || typeof item !== "object";
    })
  );
}

/** Whether a piece of SQL text reads no column. `false` when it might. */
function literalReadsNothing(text: string): boolean {
  let type = false;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const match = TOKEN.exec(text);
    if (match === null) return false;
    const word = match[1]?.toLowerCase();
    if (word === undefined) {
      if (match[0] === "::") type = true;
      continue;
    }
    if (type) {
      // `double precision` and `character varying` are one type name.
      type = word === "double" || word === "character";
      continue;
    }
    if (KEYWORDS.has(word)) type = word === "as";
    else if (!FUNCTIONS.has(word) || !/^\s*\(/.test(text.slice(TOKEN.lastIndex))) return false;
  }
  return true;
}

function readNode(node: Node, add: (name: string) => boolean): boolean {
  const all = (...nodes: readonly unknown[]): boolean =>
    nodes.every(
      (item) =>
        // A `where` object has no `k`: what it reads is not recorded.
        typeof (item as Partial<Node>).k === "string" && readNode(item as Node, add),
    );
  switch (node.k) {
    case "col":
      return add(node.name);
    case "lit":
      return true;
    case "field":
    case "cast":
    case "json":
    case "extract":
    case "tz":
      return all(node.e);
    case "op":
    case "range":
      return all(node.a, node.b);
    case "fn":
    case "concat":
      return all(...node.args);
    case "includes":
      return all(node.list, node.value);
    case "case":
      return all(...node.branches.flat(), node.otherwise);
    case "and":
    case "or":
      return all(...node.parts);
    default:
      return false;
  }
}

type ClosedSearch = {
  readonly rule: WarningRule;
  readonly table: string;
  readonly target: string;
  readonly reason: string;
  readonly location?: { readonly file: string; readonly line: number };
};

/**
 * OKM2134: a generated `tsvector` the reporting role does not hold, and the column that closes it.
 *
 * It reads the grants the catalog ends with, so a vector the table's `grants` name is silent.
 *
 * @param input - Built schema, roles attached
 * @param roles - Roles config, when the project has one
 * @returns One finding per closed vector on a table the role reads in part
 */
export function closedSearchFindings(
  input: {
    readonly catalog: Catalog;
    readonly model: Readonly<Record<string, TableModel>>;
  },
  roles: RolesInput | undefined,
): ClosedSearch[] {
  const rule = warningRule("search-not-granted");
  if (rule === undefined || roles === undefined) return [];
  const role = normalizeRoles(roles).find((entry) => entry.key === "reporting")?.name;
  if (role === undefined) return [];
  const found: ClosedSearch[] = [];
  for (const model of Object.values(input.model)) {
    // A whole-table `SELECT` is no column list, so only a role that holds a list is here.
    const lists = input.catalog.objects.flatMap((object) => {
      if (object.kind !== "grant" || object.identity.role !== role) return [];
      if (object.identity.object.name !== model.sql) return [];
      const list = columnList(object.identity.privilege);
      return list?.base === "SELECT" ? [list] : [];
    });
    if (lists.length === 0) continue;
    const held = new Set(lists.flatMap((list) => list.columns));
    for (const column of model.columns) {
      if (column.vectorBuild === undefined || held.has(column.sql)) continue;
      const reads = vectorSources(column.vectorBuild, model.columns);
      const closing = (reads ?? []).flatMap((name) => {
        const source = model.columns.find((item) => item.sql === name);
        if (source === undefined) return [];
        if (source.hidden !== false) return [`${name}, which is .hidden()`];
        if (source.sensitive) return [`${name}, which is .sensitive()`];
        return held.has(name) ? [] : [`${name}, which the table's grants leave out for ${role}`];
      });
      const why =
        reads === undefined
          ? "the columns its expression reads cannot be known"
          : `it reads ${closing.join(" and ")}`;
      const target = `${model.sql}.${column.sql}`;
      found.push({
        rule,
        table: model.sql,
        target,
        reason: `${role} cannot search ${target}: ${why}.`,
      });
    }
  }
  return found;
}
