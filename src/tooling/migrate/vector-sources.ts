/**
 * The columns a generated expression reads, from what `.generated()` recorded, and the two
 * findings that need them: OKM2134 and OKM2137.
 *
 * The words of a `tsvector` can be read back from it, so the reporting role gets one only when
 * it holds every column the expression reads. Columns come from the interpolations of a `sql`
 * fragment and the `col` nodes of an `okmodel/expr` value. Literal SQL between them can name a
 * column nobody recorded, so it may hold only what reads no column: punctuation, numbers,
 * strings, casts, a few keywords, and calls of built-in functions. Anything else, and the
 * columns are unknown. A column the walk did see is read whatever is unknown beside it.
 */

import type { Catalog } from "../../contracts/catalog/types.js";
import { isExpr, nodeOf } from "../../dialects/pg/expr/brand.js";
import type { Node } from "../../dialects/pg/expr/node.js";
import { callMark, type CallMark } from "../../dialects/pg/fn/call-mark.js";
import { columnHandle, isColumnHandle } from "../../dialects/pg/handles.js";
import type { ColumnModel, TableModel } from "../../dialects/pg/model.js";
import { isOperator, operatorValue } from "../../dialects/pg/operators.js";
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

/** The columns a generated expression is seen to read. */
type Reads = {
  /** SQL names, sorted. Each is a certain read: a column handle, a `col` node, or a `where` key. */
  readonly names: readonly string[];
  /** `false` when the expression can also read a column nobody recorded. */
  readonly complete: boolean;
};

/**
 * The SQL names of all the columns a generated expression reads.
 *
 * @param build - Callback `.generated()` stored
 * @param columns - Every column of its table
 * @returns The names, or `undefined` when they cannot all be known
 */
export function vectorSources(
  build: NonNullable<ColumnModel["generatedBuild"]>,
  columns: readonly ColumnModel[],
): readonly string[] | undefined {
  const reads = generatedReads(build, columns);
  return reads.complete ? reads.names : undefined;
}

/**
 * Walks what a `.generated()` callback returns.
 *
 * @param build - Callback `.generated()` stored
 * @param columns - Every column of its table
 * @returns The reads seen, and whether they are all of them
 */
function generatedReads(
  build: NonNullable<ColumnModel["generatedBuild"]>,
  columns: readonly ColumnModel[],
): Reads {
  const handles = Object.fromEntries(
    columns.map((column) => [
      column.field,
      columnHandle(column.sql, { dataType: column.dataType }),
    ]),
  );
  const found = new Set<string>();
  let complete = true;
  const unknown = (): void => {
    complete = false;
  };
  const add = (column: ColumnModel | undefined): void => {
    if (column === undefined) unknown();
    else found.add(column.sql);
  };
  // A handle holds the SQL name. A `col` node and a `where` key name a field or a SQL name, the way
  // the printer reads them.
  const bySql = (name: string): ColumnModel | undefined =>
    columns.find((item) => item.sql === name);
  const byField = (name: string): ColumnModel | undefined =>
    columns.find((item) => item.field === name) ?? bySql(name);

  const call = (mark: CallMark): void => {
    for (const arg of mark.args) {
      if (arg.k === "col") add(byField(arg.n));
      else if (arg.k === "call") call(arg.mark);
      else if (arg.k === "expr") value(arg.e);
    }
  };

  const text = (fragment: SqlText): void => {
    const parts = sqlParts(fragment);
    if (parts === undefined) return unknown();
    if (!parts.strings.every(literalReadsNothing)) unknown();
    for (const item of parts.values) {
      if (isColumnHandle(item) || isSqlText(item)) value(item);
      else if (typeof item === "string") {
        if (!literalReadsNothing(item)) unknown();
      } else if (typeof item === "object" && item !== null) unknown();
    }
  };

  /** A handle, `sql`, an expression, a typed call, an operator, a list, or a `where` object. */
  const value = (item: unknown): void => {
    if (isColumnHandle(item)) return add(bySql(item.name));
    if (isSqlText(item)) return text(item);
    if (isExpr(item)) return node(nodeOf(item));
    const mark = callMark(item);
    if (mark !== undefined) {
      unknown();
      return call(mark);
    }
    if (isOperator(item)) return value(operatorValue(item));
    if (Array.isArray(item)) return item.forEach(value);
    if (typeof item !== "object" || item === null) return;
    // A `where` object: its keys are columns. It never counts as the complete list.
    unknown();
    for (const [key, operand] of Object.entries(item)) {
      add(byField(key));
      value(operand);
    }
  };

  const node = (item: Node): void => {
    const all = (...items: readonly unknown[]): void => {
      for (const each of items) {
        // A `where` object has no `k`.
        if (typeof (each as Partial<Node> | null)?.k === "string") node(each as Node);
        else value(each);
      }
    };
    const mark = callMark(item);
    if (mark !== undefined) call(mark);
    switch (item.k) {
      case "col":
        return add(byField(item.name));
      case "lit":
        return;
      case "field":
      case "cast":
      case "json":
      case "extract":
      case "tz":
        return all(item.e);
      case "op":
      case "range":
        return all(item.a, item.b);
      case "fn":
      case "concat":
        return all(...item.args);
      case "includes":
        return all(item.list, item.value);
      case "case":
        return all(...item.branches.flat(), item.otherwise);
      case "and":
      case "or":
        return all(...item.parts);
      default:
        return unknown();
    }
  };

  value(build(handles as never));
  return { names: [...found].sort(), complete };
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

type ColumnFinding = {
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
): ColumnFinding[] {
  const rule = warningRule("search-not-granted");
  if (rule === undefined || roles === undefined) return [];
  const role = normalizeRoles(roles).find((entry) => entry.key === "reporting")?.name;
  if (role === undefined) return [];
  const found: ColumnFinding[] = [];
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
      // Only a vector the generator hid. One the author marked is not the role's to search.
      if (column.hiddenByDefault !== true || column.generatedBuild === undefined) continue;
      if (held.has(column.sql)) continue;
      const reads = vectorSources(column.generatedBuild, model.columns);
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

/**
 * OKM2137: a generated column that reads a `.hidden()` or `.sensitive()` column and lacks the mark.
 *
 * It needs no roles and no server. A column written as text in `sql` is not seen. PostgreSQL refuses
 * a generated column that reads another one, so there is no chain to follow.
 *
 * @param input - Built schema
 * @returns One finding per generated column that shows one
 */
export function exposedSourceFindings(input: {
  readonly model: Readonly<Record<string, TableModel>>;
}): ColumnFinding[] {
  const rule = warningRule("generated-shows-hidden");
  if (rule === undefined) return [];
  const found: ColumnFinding[] = [];
  for (const model of Object.values(input.model)) {
    if (model.external === true) continue;
    for (const column of model.columns) {
      // A hidden copy is off the default row and redacted with its source.
      if (column.generatedBuild === undefined || column.hidden !== false) continue;
      const names = new Set(generatedReads(column.generatedBuild, model.columns).names);
      const shown = model.columns.flatMap((source) => {
        if (!names.has(source.sql)) return [];
        const marks = [
          ...(source.hidden === false ? [] : [".hidden()"]),
          ...(source.sensitive && !column.sensitive ? [".sensitive()"] : []),
        ];
        return marks.length === 0
          ? []
          : [`${model.sql}.${source.sql}, which is ${marks.join(" and ")}`];
      });
      if (shown.length === 0) continue;
      const target = `${model.sql}.${column.sql}`;
      found.push({
        rule,
        table: model.sql,
        target,
        reason: `${target} is generated from ${shown.join(", and from ")}, and does not carry the mark.`,
      });
    }
  }
  return found;
}
