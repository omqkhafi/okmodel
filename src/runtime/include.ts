/**
 * LATERAL include planner. Loaded on the first include.
 */

import { throwNamed } from "../contracts/error.js";
import { closedKeys, refuseOption, refuseValue } from "../contracts/option.js";
import type { ColumnModel, QuerySchema, RelationModel } from "../dialects/pg/model.js";
import {
  absentRelationTable,
  emitJoin,
  emitRelationFrom,
  emitOrder,
  emitPrimaryOrder,
  emitWhere,
  fail,
  registerFailFix,
  indexes,
  isRecord,
  needsOperatorSql,
  orderScan,
  jsonExpr,
  list,
  projectExpr,
  quote,
  readLimit,
  refuseHidden,
  selectedColumns,
  cell,
  decodeResult,
  type Built,
  type IncludeOut,
  type IncludeHooks,
  type Outputs,
  type Plan,
  type Indexed,
  type ParsedInclude,
  type ReadCall,
  type Sink,
} from "./plan.js";
import { capLimit } from "./limits.js";
import type { Limits } from "./plan.js";

registerFailFix("OKM1105", "Pass a limit on the include.");

const INCLUDE_OPTIONS = ["all", "include", "limit", "orderBy", "select", "where"] as const;

/**
 * Opens and closes one level of the plan key.
 *
 * Names are written as JSON strings, which escape every control character, and a SQL fragment is
 * built from identifiers that cannot hold one (OKM1122), so nothing else can be mistaken for
 * these. Every level is written between them, so two include trees that differ anywhere give
 * two keys, and a mark that belongs to one include cannot move to its sibling or its child.
 */
const OPEN = "\u0001";
const CLOSE = "\u0002";

/**
 * Marks an include, its columns, and every include under it, to any depth.
 *
 * The shape of the tree is the plan key's, because the statement text and the way a row is
 * decoded both follow it: which relation, its kind, which columns in which order, whether the
 * key is added to find the row, and what is nested.
 *
 * @param include - A parsed include
 * @param sink - Statement buffer
 */
function markShape(include: ParsedInclude, sink: Sink): void {
  const kind = include.morphTo === undefined ? include.relation.kind : "morph";
  sink.mark(`i${OPEN}${JSON.stringify(include.name)}${OPEN}${kind}${OPEN}`);
  for (const column of include.columns) {
    sink.mark(`s${OPEN}${JSON.stringify(column.field)}${OPEN}`);
  }
  if (include.presence !== undefined)
    sink.mark(`p${OPEN}${JSON.stringify(include.presence.field)}${OPEN}`);
  for (const nested of include.nested) markShape(nested, sink);
  sink.mark(CLOSE);
}

/** Opens the join of one include in the plan key. {@link markShape} is its twin on the select side. */
function openJoin(include: ParsedInclude, sink: Sink): void {
  sink.mark(`j${OPEN}${JSON.stringify(include.name)}${OPEN}`);
}

/** A morph reads at the top level of a read. Under another include it is OKM1120. */
function refuseNestedMorph(include: ParsedInclude): void {
  if (include.relation.morph?.direction !== "to") return;
  fail(
    "OKM1120",
    `Include ${include.name} is a morph and cannot be nested in this version.`,
    `Include ${include.name} at the top level of the read: include: { ${include.name}: true }.`,
  );
}

/** Columns a to-one include projects: its own, and the key when it is not among them. */
function ownWidth(include: ParsedInclude): number {
  return Math.max(include.columns.length + (include.presence === undefined ? 0 : 1), 1);
}

/** The name a parent gives a column its nested to-one include exposes. */
function nestedName(index: number, name: string): string {
  return `n${String(index)}_${name.startsWith("c") ? name.slice(1) : name}`;
}

/**
 * Names the columns a to-one include's subquery exposes, in order.
 *
 * Its own columns come first, then for each nested include: one JSON column for a to-many, or
 * the columns the nested to-one itself exposes, to any depth.
 *
 * @param include - A to-one include
 * @returns Column names of the subquery
 */
function exposed(include: ParsedInclude): string[] {
  const names: string[] = [];
  for (let slot = 0; slot < ownWidth(include); slot += 1) names.push(`c${String(slot)}`);
  for (let index = 0; index < include.nested.length; index += 1) {
    const nested = include.nested[index];
    if (nested === undefined) continue;
    refuseNestedMorph(nested);
    if (nested.relation.kind === "many") {
      names.push(nestedName(index, "0"));
      continue;
    }
    for (const name of exposed(nested)) names.push(nestedName(index, name));
  }
  return names;
}

/**
 * Describes an include read from a JSON column: a to-many, or anything under a to-many.
 *
 * Each item is an array: the columns, then one JSON column for each nested include, so the
 * nested ones sit at `base + index`, where `base` is at least one (an empty select writes `1`).
 *
 * @param include - A parsed include
 * @param at - Row column of the JSON for a root include, item index for a nested one
 * @returns Where to find the include's values
 */
function jsonOut(include: ParsedInclude, at: number): IncludeOut {
  const base = Math.max(include.columns.length, 1);
  return {
    name: include.name,
    kind: include.relation.kind,
    ...(include.dl !== undefined ? { dl: include.dl } : {}),
    at,
    fields: include.columns.map((item, index) => ({
      key: item.field,
      at: index,
      decode: item.decode,
    })),
    nested: include.nested.map((nested, index) => jsonOut(nested, base + index)),
  };
}

/**
 * Describes a to-one include read from the row's own columns, and what it takes.
 *
 * @param include - A to-one include
 * @param base - Row column of its first exposed column
 * @returns The description and the number of columns it uses
 */
function layoutOne(include: ParsedInclude, base: number): { out: IncludeOut; width: number } {
  let cursor = base + ownWidth(include);
  const nested: IncludeOut[] = [];
  for (const child of include.nested) {
    if (child.relation.kind === "many") {
      nested.push(jsonOut(child, cursor));
      cursor += 1;
      continue;
    }
    const inner = layoutOne(child, cursor);
    nested.push(inner.out);
    cursor += inner.width;
  }
  return {
    out: {
      name: include.name,
      kind: "one",
      ...(include.dl !== undefined ? { dl: include.dl } : {}),
      at: base + include.anchor,
      fields: include.columns.map((item, index) => ({
        key: item.field,
        at: base + index,
        decode: item.decode,
      })),
      nested,
    },
    width: cursor - base,
  };
}

function emitIncludeSelect(
  include: ParsedInclude,
  alias: string,
  sink: Sink,
  outputs: Built | undefined,
  column: number,
): number {
  markShape(include, sink);
  const morph = include.morphTo;
  if (morph !== undefined) {
    if (column > 0 || outputs?.fields.length) sink.text(", ");
    sink.text(alias);
    sink.text(".payload");
    outputs?.includes.push({
      name: include.name,
      kind: "one",
      at: column,
      fields: [],
      nested: [],
      morph: {
        typeKey: morph.typeKey,
        targets: morph.targets.map((target) => ({
          type: target.type,
          fields: target.columns.map((item, at) => ({
            key: item.field,
            at,
            decode: item.decode,
          })),
        })),
      },
    });
    return column + 1;
  }
  if (include.relation.kind === "many") {
    if (column > 0 || outputs?.fields.length) sink.text(", ");
    sink.text(alias);
    sink.text(".rows");
    outputs?.includes.push(jsonOut(include, column));
    return column + 1;
  }
  const names = exposed(include);
  for (let index = 0; index < names.length; index += 1) {
    if (column + index > 0) sink.text(", ");
    sink.text(alias);
    sink.text(".");
    sink.text(names[index] ?? "");
  }
  if (outputs !== undefined) outputs.includes.push(layoutOne(include, column).out);
  return column + names.length;
}

function emitIncludeJoin(
  schema: QuerySchema,
  include: ParsedInclude,
  sink: Sink,
  parentAlias: string,
  alias: string,
  depth: number,
): void {
  openJoin(include, sink);
  if (include.morphTo !== undefined) {
    emitMorphJoin(schema, include, sink, parentAlias, alias, depth);
  } else if (include.relation.kind === "many") {
    const child = childIndex(schema, include.relation);
    sink.text(" left join lateral (");
    emitRows(
      schema,
      include,
      child,
      sink,
      parentAlias,
      `r${String(depth)}_${include.name}`,
      depth + 1,
      " as rows",
    );
    sink.text(") ");
    sink.text(alias);
    sink.text(" on true");
  } else {
    emitOneJoin(schema, include, sink, parentAlias, alias, depth);
  }
  sink.mark(CLOSE);
}

/** A to-one include: one lateral subquery that exposes its columns and what is nested under it. */
function emitOneJoin(
  schema: QuerySchema,
  include: ParsedInclude,
  sink: Sink,
  parentAlias: string,
  alias: string,
  depth: number,
): void {
  const child = childIndex(schema, include.relation);
  const childAlias = `r${String(depth)}_${include.name}`;
  sink.text(" left join lateral (select ");
  const projected =
    include.presence === undefined ? include.columns : [...include.columns, include.presence];
  for (let index = 0; index < projected.length; index += 1) {
    const item = projected[index];
    if (item === undefined) continue;
    if (index > 0) sink.text(", ");
    sink.text(projectExpr(`${childAlias}.${quote(item.sql)}`, item.dataType));
    sink.text(" as c");
    sink.text(String(index));
  }
  if (projected.length === 0) sink.text("1 as c0");
  for (let index = 0; index < include.nested.length; index += 1) {
    const nested = include.nested[index];
    if (nested === undefined) continue;
    refuseNestedMorph(nested);
    const from = `n${String(index)}`;
    const sources = nested.relation.kind === "many" ? ["rows"] : exposed(nested);
    for (const source of sources) {
      sink.text(", ");
      sink.text(from);
      sink.text(".");
      sink.text(source);
      sink.text(" as ");
      sink.text(nestedName(index, nested.relation.kind === "many" ? "0" : source));
    }
  }
  sink.text(" from ");
  sink.text(quote(child.model.sql));
  sink.text(" ");
  sink.text(childAlias);
  for (let index = 0; index < include.nested.length; index += 1) {
    const nested = include.nested[index];
    if (nested === undefined) continue;
    emitIncludeJoin(schema, nested, sink, childAlias, `n${String(index)}`, depth + 1);
  }
  sink.text(" where ");
  emitJoin(sink, parentAlias, childAlias, include.relation);
  emitWhere(schema, child, include.where, sink, childAlias, depth + 1, true);
  sink.text(" limit 1) ");
  sink.text(alias);
  sink.text(" on true");
}

/**
 * The rows of a to-many include as one JSON array, with every include under it.
 *
 * Each item is `json_build_array(columns..., nested...)`. A nested include is the same shape one
 * level down, so the text recurses to any depth. A root to-many writes it as a lateral subquery
 * (`label` is ` as rows`). A nested one is a scalar subquery (`label` is empty).
 *
 * @param schema - Connected schema
 * @param include - The to-many include, or a nested include of any kind
 * @param child - Its related table
 * @param sink - Statement buffer
 * @param parentAlias - Alias of the table it hangs from
 * @param childAlias - Alias of its own table
 * @param depth - Nesting depth, one more for each level
 * @param label - Alias text after the aggregate
 */
function emitRows(
  schema: QuerySchema,
  include: ParsedInclude,
  child: Indexed,
  sink: Sink,
  parentAlias: string,
  childAlias: string,
  depth: number,
  label: string,
): void {
  sink.text("select coalesce(json_agg(item order by ord), '[]'::json)");
  sink.text(label);
  sink.text(" from (select item, row_number() over () as ord from (select json_build_array(");
  const selected = include.columns;
  for (let index = 0; index < selected.length; index += 1) {
    const item = selected[index];
    if (item === undefined) continue;
    if (index > 0) sink.text(", ");
    sink.text(jsonExpr(`${childAlias}.${quote(item.sql)}`, item.dataType));
  }
  if (selected.length === 0) sink.text("1");
  for (const nested of include.nested) {
    sink.text(", ");
    emitNestedAggregate(schema, nested, sink, childAlias, depth + 1);
  }
  sink.text(") as item from ");
  emitRelationFrom(schema, include.relation, child, sink, parentAlias, childAlias, depth);
  emitWhere(schema, child, include.where, sink, childAlias, depth, true);
  emitIncludeOrder(child, include.orderBy, sink, childAlias);
  emitIncludeLimit(include, sink);
  sink.text(") limited) ordered");
}

/** A default limit adds `d` to the plan mark, so a cached plan knows which limit the caller wrote. */
function emitIncludeLimit(include: ParsedInclude, sink: Sink): void {
  if (include.limit === undefined) return;
  sink.text(" limit ");
  sink.param(String(include.limit));
  sink.mark(`l:${String(include.limit)}${include.dl === undefined ? "" : "d"}`);
}

function emitNestedAggregate(
  schema: QuerySchema,
  include: ParsedInclude,
  sink: Sink,
  alias: string,
  depth: number,
): void {
  refuseNestedMorph(include);
  openJoin(include, sink);
  const child = childIndex(schema, include.relation);
  sink.text("(");
  emitRows(schema, include, child, sink, alias, `n${String(depth)}_${include.name}`, depth, "");
  sink.text(")");
  sink.mark(CLOSE);
}

/**
 * Columns an include returns.
 *
 * A named `select` that includes a hidden column is OKM1120, the same as
 * `where` and `orderBy`. An omitted `select` still drops hidden columns.
 *
 * @param table - The related table
 * @param select - The caller's list, or `undefined` for the default
 * @returns Columns the include projects
 */
function includeColumns(table: Indexed, select: unknown): readonly ColumnModel[] {
  const columns = selectedColumns(table, select);
  if (select === undefined) return omitHidden(columns);
  for (const column of columns) refuseHidden(column);
  return columns;
}

/** Includes never return a hidden column when `select` is omitted. */
function omitHidden(columns: readonly ColumnModel[]): readonly ColumnModel[] {
  for (const column of columns) {
    if (!column.hidden) continue;
    return columns.filter((item) => !item.hidden);
  }
  return columns;
}

function readIncludes(
  schema: QuerySchema,
  table: Indexed,
  include: unknown,
  all: string | undefined,
  limits: Limits | undefined,
): readonly ParsedInclude[] {
  if (include === undefined) return [];
  if (!isRecord(include)) {
    fail(
      "OKM1120",
      "include must be an object of relations.",
      `Pass include: { ${[...table.relations.keys()][0] ?? "posts"}: true }, an object of relation names to true or an options object.`,
    );
  }
  const parsed: ParsedInclude[] = [];
  for (const name of Object.keys(include)) {
    const relation = table.relations.get(name);
    if (relation === undefined) {
      throwNamed(
        "OKM1120",
        name,
        [...table.relations.keys()],
        `Include ${name} is not a relation of ${table.model.name}. Accepted names: ${list([...table.relations.keys()])}.`,
        `Name a relation of ${table.model.name}.`,
      );
    }
    parsed.push(parseInclude(schema, name, relation, include[name], all, limits));
  }
  return parsed;
}

function parseInclude(
  schema: QuerySchema,
  name: string,
  relation: RelationModel,
  value: unknown,
  all: string | undefined,
  limits: Limits | undefined,
): ParsedInclude {
  if (relation.morph?.direction === "to") return parseMorph(schema, name, relation, value);
  if (value === true) {
    const dl = relation.kind === "many" && all === undefined ? limits?.include : undefined;
    if (relation.kind === "many" && all === undefined && dl === undefined) {
      fail("OKM1105", `Include ${name} is to-many and has no limit. Pass a limit.`);
    }
    const child = childIndex(schema, relation);
    const columns = omitHidden(selectedColumns(child, undefined));
    return {
      name,
      relation,
      where: undefined,
      orderBy: undefined,
      limit: dl,
      ...(dl !== undefined ? { dl } : {}),
      columns,
      ...anchored(child, columns),
      nested: [],
    };
  }
  if (!isRecord(value)) {
    refuseValue(
      "include",
      `the relation \`${name}\``,
      value,
      `Pass include: { ${name}: true }, or an object of ${INCLUDE_OPTIONS.join(", ")}.`,
    );
  }
  if ("computed" in value) {
    refuseOption(
      `include ${name}`,
      "computed",
      INCLUDE_OPTIONS,
      "Pass computed on the parent read, or read the aggregate with aggregate() on the related table.",
    );
  }
  closedKeys(`include ${name}`, value, INCLUDE_OPTIONS);
  if (relation.kind !== "many" && value.limit !== undefined) {
    fail(
      "OKM1120",
      `Include ${name} is to-one and does not accept limit.`,
      "Leave limit out. A to-one include returns one row.",
    );
  }
  const reason = typeof value.all === "string" ? value.all : all;
  let limit: number | undefined;
  let dl: number | undefined;
  if (value.limit !== undefined) {
    limit = readLimit(value.limit, `include ${name}`);
    if (reason === undefined) capLimit(limit, limits?.max);
  } else if (relation.kind === "many" && reason === undefined) {
    limit = dl = limits?.include;
  }
  if (relation.kind === "many" && limit === undefined && reason === undefined) {
    fail("OKM1105", `Include ${name} is to-many and has no limit. Pass a limit.`);
  }
  const child = childIndex(schema, relation);
  const columns = includeColumns(child, value.select);
  const nestedValue = value.include;
  const nested =
    nestedValue === undefined ? [] : readIncludes(schema, child, nestedValue, reason, limits);
  return {
    name,
    relation,
    where: value.where,
    orderBy: value.orderBy,
    limit,
    ...(dl !== undefined ? { dl } : {}),
    columns,
    ...anchored(child, columns),
    nested,
  };
}

function anchored(
  table: Indexed,
  columns: readonly ColumnModel[],
): { readonly presence: ColumnModel | undefined; readonly anchor: number } {
  const pk = table.model.primary[0];
  // No primary key: the first projected column is null only when the join misses.
  if (pk === undefined) return { presence: undefined, anchor: 0 };
  const selected = columns.findIndex((column) => column.field === pk);
  if (selected >= 0) return { presence: undefined, anchor: selected };
  return { presence: table.columns.get(pk), anchor: columns.length };
}

/** The morph planner reached a relation that is not a morph. The caller checks first. */
function notMorph(name: string): never {
  return fail(
    "OKM1120",
    `Include ${name} is not a morph.`,
    `Declare ${name} with morph() on the table, or include it as a plain relation: include: { ${name}: true }.`,
  );
}

function childIndex(schema: QuerySchema, relation: RelationModel): Indexed {
  const child = indexes(schema).get(relation.table);
  if (child === undefined) absentRelationTable(relation.name, relation.table);
  return child;
}

/**
 * Decodes a result that has includes.
 *
 * @param plan - Compiled plan
 * @param rows - Wire rows
 * @param table - Table the call named
 * @returns The call's value
 */
function parseMorph(
  schema: QuerySchema,
  name: string,
  relation: RelationModel,
  value: unknown,
): ParsedInclude {
  if (value !== true) {
    fail(
      "OKM1120",
      `Include ${name} is a morph. Pass true. select, where, orderBy, and limit are not available on it.`,
      `Pass include: { ${name}: true }.`,
    );
  }
  const morph = relation.morph;
  if (morph === undefined) notMorph(name);
  const planned: NonNullable<ParsedInclude["morphTo"]>["targets"][number][] = [];
  for (const target of morph.targets) {
    const child = indexes(schema).get(target.table);
    if (child === undefined) {
      absentRelationTable(name, target.table);
    }
    planned.push({
      type: target.type,
      table: target.table,
      sql: target.sql,
      keySql: target.keySql,
      columns: omitHidden(selectedColumns(child, undefined)),
    });
  }
  return {
    name,
    relation,
    where: undefined,
    orderBy: undefined,
    limit: undefined,
    columns: [],
    presence: undefined,
    anchor: 0,
    nested: [],
    morphTo: {
      typeKey: morph.typeField,
      typeSql: morph.typeSql,
      idSql: morph.idSql,
      targets: planned,
    },
  };
}

function emitMorphJoin(
  schema: QuerySchema,
  include: ParsedInclude,
  sink: Sink,
  parentAlias: string,
  alias: string,
  depth: number,
): void {
  const morph = include.morphTo;
  if (morph === undefined) notMorph(include.name);
  sink.text(" left join lateral (select payload from (");
  for (let index = 0; index < morph.targets.length; index += 1) {
    const target = morph.targets[index];
    if (target === undefined) continue;
    if (index > 0) sink.text(" union all ");
    const childAlias = `m${String(depth)}_${include.name}_${String(index)}`;
    const child = indexes(schema).get(target.table);
    if (child === undefined) absentRelationTable(include.name, target.table);
    sink.text("select json_build_array(");
    sink.param(target.type);
    sink.text("::text");
    sink.mark(`mt:${target.type}`);
    for (const column of target.columns) {
      sink.text(", ");
      sink.text(jsonExpr(`${childAlias}.${quote(column.sql)}`, column.dataType));
    }
    sink.text(") as payload from ");
    sink.text(quote(target.sql));
    sink.text(" ");
    sink.text(childAlias);
    sink.text(" where ");
    sink.text(parentAlias);
    sink.text(".");
    sink.text(quote(morph.typeSql));
    sink.text(" = ");
    sink.param(target.type);
    sink.text("::text");
    sink.text(" and ");
    sink.text(childAlias);
    sink.text(".");
    sink.text(quote(target.keySql));
    sink.text(" = ");
    sink.text(parentAlias);
    sink.text(".");
    sink.text(quote(morph.idSql));
    emitWhere(schema, child, undefined, sink, childAlias, depth + 1, true);
  }
  sink.text(") matched limit 1) ");
  sink.text(alias);
  sink.text(" on true");
}

function decodeMorph(include: IncludeOut, row: readonly (string | null)[]): unknown {
  const morph = include.morph;
  if (morph === undefined) return null;
  const raw = row[include.at];
  if (raw === null || raw === undefined) return null;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return null;
  const type = parsed[0];
  if (typeof type !== "string") return null;
  let target: (typeof morph.targets)[number] | undefined;
  for (const item of morph.targets) {
    if (item.type === type) target = item;
  }
  if (target === undefined) return null;
  const child: Record<string, unknown> = {};
  for (const field of target.fields) {
    child[field.key] = jsonCell(parsed[field.at + 1], field.decode);
  }
  child[morph.typeKey] = type;
  return child;
}

export function decodeIncluded(
  plan: Plan,
  rows: readonly (readonly (string | null)[])[],
  table: string,
): unknown {
  return decodeResult(plan, rows, table, decodeRowIncluded);
}

function decodeRowIncluded(
  outputs: Outputs,
  row: readonly (string | null)[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of outputs.fields) {
    result[field.key] = cell(row[field.at], field.decode);
  }
  for (const include of outputs.includes) {
    result[include.name] = decodeInclude(include, row);
  }
  return result;
}

function decodeInclude(include: IncludeOut, row: readonly (string | null)[]): unknown {
  if (include.morph !== undefined) return decodeMorph(include, row);
  if (include.kind === "many") {
    const raw = row[include.at];
    return raw === null || raw === undefined ? [] : decodeJsonInclude(include, JSON.parse(raw));
  }
  const presence = row[include.at];
  if (presence === null || presence === undefined) return null;
  const child: Record<string, unknown> = {};
  for (const field of include.fields) {
    child[field.key] = cell(row[field.at], field.decode);
  }
  for (const nested of include.nested) {
    child[nested.name] = decodeInclude(nested, row);
  }
  return child;
}

/** One item of a JSON include: its columns, then each nested include, to any depth. */
function decodeJsonItem(include: IncludeOut, item: readonly unknown[]): Record<string, unknown> {
  const child: Record<string, unknown> = {};
  for (const field of include.fields) {
    child[field.key] = jsonCell(item[field.at], field.decode);
  }
  for (const nested of include.nested) {
    child[nested.name] = decodeJsonInclude(nested, item[nested.at]);
  }
  return child;
}

function decodeJsonInclude(include: IncludeOut, value: unknown): unknown {
  if (!Array.isArray(value)) return include.kind === "many" ? [] : null;
  const rows: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!Array.isArray(item)) continue;
    rows.push(decodeJsonItem(include, item));
  }
  return include.kind === "one" ? (rows[0] ?? null) : rows;
}

function jsonCell(value: unknown, decode: ((wire: string) => unknown) | undefined): unknown {
  if (value === null || value === undefined) return null;
  const wire = typeof value === "string" ? value : JSON.stringify(value);
  return decode === undefined ? wire : decode(wire);
}

/**
 * Orders a to-many include, then breaks ties on the primary key.
 *
 * A limit without that tie-break can return a different row when two related
 * rows share the sort value. Keys the caller already named stay in their order.
 *
 * @param child - The related table
 * @param orderBy - The include's order, when one was passed
 * @param sink - Statement buffer
 * @param alias - The related table's alias
 */
function emitIncludeOrder(child: Indexed, orderBy: unknown, sink: Sink, alias: string): void {
  emitOrder(child, orderBy, sink, alias);
  const named = isRecord(orderBy) ? Object.keys(orderBy) : [];
  if (named.length === 0) {
    if (child.model.primary.length > 0) emitPrimaryOrder(child, sink, alias);
    return;
  }
  for (const field of child.model.primary) {
    if (named.includes(field)) continue;
    const column = child.columns.get(field);
    if (column === undefined) continue;
    sink.text(", ");
    sink.text(alias);
    sink.text(".");
    sink.text(quote(column.sql));
    sink.text(" asc");
  }
}

/**
 * Reports whether an include filter needs the operator compiler.
 *
 * `matches` and `relevance` compile with that compiler. A text pattern does not.
 *
 * @param schema - Connected schema
 * @param call - The read
 * @returns `true` when an include clause needs the compiler and it is not loaded
 */
function needsOperator(schema: QuerySchema, call: ReadCall): boolean {
  const table = indexes(schema).get(call.table);
  if (table === undefined) return false;
  return walkOperators(schema, table, call.include);
}

function walkOperators(schema: QuerySchema, table: Indexed, include: unknown): boolean {
  if (!isRecord(include)) return false;
  for (const name of Object.keys(include)) {
    const value = include[name];
    if (!isRecord(value)) continue;
    const relation = table.relations.get(name);
    if (relation === undefined) continue;
    const child = indexes(schema).get(relation.table);
    if (child === undefined) continue;
    if (needsOperatorSql(child, value.where) || (orderScan(value.orderBy) & 1) !== 0) return true;
    if (walkOperators(schema, child, value.include)) return true;
  }
  return false;
}

/** Hooks the read planner calls after this module has loaded. */
export const includeHooks: IncludeHooks = {
  read: readIncludes,
  select: emitIncludeSelect,
  join: emitIncludeJoin,
  needsOperator,
};
