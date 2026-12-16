/**
 * `distinct` on `find` and `count` (spec section 10).
 *
 * `distinct: true` on `find` keeps one row per different combination of the
 * selected fields. `distinct: [fields]` keeps the first row of each key under
 * `orderBy`, which must start with the same keys. On `count`, `true` counts
 * distinct rows and a list counts distinct values of those fields.
 * Loaded on the first call that names `distinct` or the removed `distinctOn`,
 * so a plain read never pays for it.
 *
 * The find statement is the one a window read writes. `select distinct` may only
 * order by a selected value, so that order goes by select position: a
 * timestamp is selected as text and an `order by` on the column would not
 * match it. A field list orders by the column, because its keys must match
 * the order expressions exactly.
 */

import { OkmError } from "../contracts/error.js";
import { decodeCount } from "../dialects/pg/misuse.js";
import { refuseValue } from "../contracts/option.js";
import type { ColumnModel } from "../dialects/pg/model.js";
import { attachHttp, decodeRows, readCall, readHandle, type Mods, type Session } from "./client.js";
import {
  absentTable,
  emitWhere,
  fail,
  indexes,
  isRecord,
  list,
  orderNamesRelation,
  quote,
  refuseHidden,
  selectedColumns,
  unknownField,
  type ArchiveView,
  type Indexed,
  type ReadBuild,
  type Sink,
} from "./plan.js";
import { statement } from "./window.js";

/** Set by `count()` so this module writes `count(distinct …)` instead of `select distinct`. */
const COUNT = Symbol.for("okm.c");

/**
 * Builds the handle for one `find` with `distinct` or `distinctOn`.
 *
 * @param session - Client session
 * @param table - Table name
 * @param options - `find` or `count` options plus `distinct`
 * @param mods - `.all` reason and presets
 * @param view - Archive visibility
 * @returns A handle that resolves to the distinct rows
 */
export function build(
  session: Session,
  table: string,
  options: object,
  mods: Mods,
  view: ArchiveView | undefined,
): Promise<unknown> & Record<string, unknown> {
  try {
    return plan(session, table, options, mods, view);
  } catch (error) {
    throw error instanceof OkmError ? attachHttp(session.http, error) : error;
  }
}

function plan(
  session: Session,
  table: string,
  options: object,
  mods: Mods,
  view: ArchiveView | undefined,
): Promise<unknown> & Record<string, unknown> {
  const record = options as Record<string | symbol, unknown>;
  const counting = record[COUNT] === true;
  const distinct = record.distinct;
  const distinctOn = record.distinctOn;
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (key === "distinct" || key === "distinctOn") continue;
    rest[key] = record[key];
  }
  const where = counting ? "count()" : "find()";
  const indexed = indexes(session.schema).get(table);
  if (indexed === undefined) absentTable(session.schema, table);
  if (distinctOn !== undefined) {
    fail(
      "OKM1120",
      `${where} does not take distinctOn.`,
      'Pass distinct: ["field"] for those fields, or distinct: true.',
    );
  }
  const listed = Array.isArray(distinct);
  if (distinct !== undefined && distinct !== true && !listed) {
    refuseValue(
      where,
      "the option `distinct`",
      distinct,
      'Pass distinct: true, or distinct: ["field"].',
    );
  }
  if (!counting && rest.computed !== undefined) {
    fail(
      "OKM1120",
      "computed does not combine with distinct.",
      "Read the computed values in a separate call, or drop distinct.",
    );
  }
  if (!counting && (rest.include !== undefined || rest.search !== undefined)) {
    fail(
      "OKM1120",
      "distinct does not take include or search.",
      "Read the related rows or the ranked list in a separate call, or drop distinct.",
    );
  }
  if (orderNamesRelation(indexed, rest.orderBy)) {
    fail(
      "OKM1127",
      "orderBy on a relation is not available with distinct.",
      "Order by a column of this table, or drop distinct.",
    );
  }
  const keys = listed ? onKeys(indexed, distinct) : undefined;
  if (counting) return countDistinct(session, table, rest, mods, view, indexed, keys);
  const columns = selectedColumns(indexed, rest.select);
  const ordinals = new Map<string, string>();
  if (keys === undefined) {
    if (rest.select === undefined || columns.length === 0) {
      fail(
        "OKM1120",
        "distinct needs select. Without it every row differs by its primary key.",
        'Pass select: ["field"], or distinct: ["field"] for the first row of each key.',
      );
    }
    const names = columns.map((column) => column.field);
    for (const field of isRecord(rest.orderBy) ? Object.keys(rest.orderBy) : []) {
      if (!names.includes(field)) {
        fail(
          "OKM1120",
          `distinct orders by a selected field. ${field} is not in select. Selected: ${list(names)}.`,
          'Add the field to select, or pass distinct: ["field"] for the first row of each key.',
        );
      }
    }
    for (const [index, name] of names.entries()) ordinals.set(name, String(index + 1));
  } else {
    leadingOrder(rest.orderBy, keys);
  }
  const head = (sink: Sink): void => {
    if (keys === undefined) {
      sink.text("distinct ");
      sink.mark("distinct|");
      return;
    }
    sink.text(`distinct on (${keys.map((key) => `t.${quote(key.sql)}`).join(", ")}) `);
    sink.mark(`on:${keys.map((key) => key.field).join(",")}|`);
  };
  const call = {
    ...readCall(
      "find",
      table,
      rest,
      mods.all,
      session.scope,
      session.schema.model[table],
      session.schema,
      view,
    ),
    build: statement(
      { items: columns.map((column) => ({ kind: "column", column })), ordinals },
      head,
    ),
    ...(session.l !== undefined ? { limits: session.l } : {}),
  };
  return readHandle(session, table, call, mods, (compiled, rows) =>
    decodeRows(compiled, rows, table),
  );
}

/**
 * `count(distinct …)` for `true` (every visible column) or a field list.
 *
 * @param session - Client session
 * @param table - Table name
 * @param rest - Count options without `distinct`
 * @param mods - `.all` reason and presets
 * @param view - Archive visibility
 * @param indexed - The table
 * @param keys - Fields from `distinct: [fields]`. Absent means every visible column
 * @returns A handle that resolves to the number
 */
function countDistinct(
  session: Session,
  table: string,
  rest: Record<string, unknown>,
  mods: Mods,
  view: ArchiveView | undefined,
  indexed: Indexed,
  keys: readonly ColumnModel[] | undefined,
): Promise<unknown> & Record<string, unknown> {
  const columns = keys ?? visibleColumns(indexed);
  const build: ReadBuild = (schema, indexedTable, sink) => {
    sink.mark(
      `count|${indexedTable.model.name}|distinct|${keys === undefined ? "*" : keys.map((key) => key.field).join(",")}|`,
    );
    sink.text(`select count(distinct ${distinctExpr(columns)})::text from `);
    sink.text(quote(indexedTable.model.sql));
    sink.text(" t");
    emitWhere(schema, indexedTable, rest.where, sink, "t", 0);
  };
  const call = {
    ...readCall(
      "count",
      table,
      rest,
      mods.all,
      session.scope,
      session.schema.model[table],
      session.schema,
      view,
    ),
    build,
  };
  return readHandle(session, table, call, mods, (_compiled, rows) => decodeCount(rows[0]?.[0]));
}

/** `count(distinct col)` or `count(distinct (a, b))`. */
function distinctExpr(columns: readonly ColumnModel[]): string {
  const refs = columns.map((column) => `t.${quote(column.sql)}`);
  const first = refs[0];
  if (refs.length === 1 && first !== undefined) return first;
  return `(${refs.join(", ")})`;
}

/** Visible columns, the operand of `count({ distinct: true })`. */
function visibleColumns(table: Indexed): readonly ColumnModel[] {
  const columns: ColumnModel[] = [];
  for (const name of table.names) {
    const column = table.columns.get(name);
    if (column === undefined || column.hidden) continue;
    columns.push(column);
  }
  if (columns.length === 0) {
    fail(
      "OKM1120",
      "distinct: true needs a visible column.",
      'Pass distinct: ["field"], naming a column that is not hidden.',
    );
  }
  return columns;
}

/** The `distinct` fields as columns. Each is a visible field of the table, once. */
function onKeys(table: Indexed, value: unknown): readonly ColumnModel[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail("OKM1120", "distinct must be true or a list of field names.", 'Pass distinct: ["field"].');
  }
  const keys: ColumnModel[] = [];
  for (const name of value) {
    const column = typeof name === "string" ? table.columns.get(name) : undefined;
    if (typeof name !== "string" || column === undefined) {
      unknownField(table, String(name));
    }
    refuseHidden(column);
    if (keys.includes(column)) {
      fail(
        "OKM1120",
        `distinct names ${name} twice.`,
        `List each field once, such as distinct: ["${name}"].`,
      );
    }
    keys.push(column);
  }
  return keys;
}

/** A field list keeps the first row of each key, so `orderBy` must open with those keys. */
function leadingOrder(orderBy: unknown, keys: readonly ColumnModel[]): void {
  const names = keys.map((key) => key.field);
  const lead = isRecord(orderBy) ? Object.keys(orderBy).slice(0, names.length) : [];
  if (lead.length < names.length || lead.some((field) => !names.includes(field))) {
    fail(
      "OKM1120",
      `distinct needs an orderBy that starts with ${list(names)}.`,
      `Pass orderBy: { ${names.map((name) => `${name}: "asc"`).join(", ")}, ... }. The keys after those pick the row each key keeps.`,
    );
  }
}
