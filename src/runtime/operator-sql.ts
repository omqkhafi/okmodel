/**
 * SQL for the 0.2 operators.
 *
 * Loaded on the first query that uses one, so a client that only compares
 * and filters text does not pay for it at startup. Text `contains` stays in
 * the planner as `LIKE`.
 */

import {
  assertBoundText,
  assertNoControl,
  assertOperatorFits,
  assertRegconfig,
  sqlType,
  textArray,
} from "../dialects/pg/operator-fit.js";
import type { ColumnModel } from "../dialects/pg/model.js";
import { rejected } from "../dialects/pg/misuse.js";
import {
  isOperator,
  operatorName,
  operatorValue,
  type OperatorName,
} from "../dialects/pg/operators.js";
import { isSearchLanguage } from "../dialects/pg/ops/search-query.js";
import { rangeMark } from "../dialects/pg/column-mark.js";
import {
  fail,
  installOperatorSql,
  installSelectValues,
  isRecord,
  isTextColumn,
  projectExpr,
  quote,
  refuseHidden,
  unknownField,
  type Built,
  type Indexed,
  type ReadCall,
  type Sink,
} from "./plan.js";
import { decodeSqlNumber, emitSqlValue } from "./sql-fragment.js";

/**
 * Compiles one 0.2 operator, or rejects a text operator on the wrong column.
 *
 * @param table - Table the where field belongs to. `ident` resolves against it
 * @param column - Field being filtered
 * @param ref - SQL reference, already quoted
 * @param name - Operator name
 * @param value - Operand the helper stored
 * @param sink - Statement builder
 * @param order - Set when the operator is an `orderBy` value. `relevance` then
 *   sorts descending. The same operator in a filter is refused.
 */
function emitStructured(
  table: Indexed,
  column: ColumnModel,
  ref: string,
  name: OperatorName,
  value: unknown,
  sink: Sink,
  order?: true,
): void {
  if (name === "sql") {
    emitSqlValue(table, ref, value, sink);
    return;
  }
  if (name === "contains" || name === "containedBy" || name === "overlaps") {
    emitContainment(column, ref, name, value, sink);
    return;
  }
  if (name === "adjacent" || name === "before" || name === "after") {
    emitRangeOp(column, ref, name, value, sink);
    return;
  }
  if (name === "isEmpty") {
    assertOperatorFits(column, name);
    sink.text(value === false ? "not isempty(" : "isempty(");
    sink.text(ref);
    sink.text(")");
    return;
  }
  if (name === "hasKey" || name === "hasAnyKey") {
    emitJsonKey(column, ref, name, value, sink);
    return;
  }
  if (name === "path") {
    emitPath(column, ref, value, sink);
    return;
  }
  if (name === "matches") {
    emitMatches(table, column, ref, value, sink);
    return;
  }
  if (name === "relevance") {
    if (order !== true) fail("OKM1121", `relevance on ${column.field} belongs in orderBy.`);
    emitRelevance(table, column, ref, value, sink);
    sink.text(" desc");
    return;
  }
  if (name === "distance" || name === "similarity") {
    emitTrigramScore(column, ref, name, value, sink, order);
    return;
  }
  if (name === "headline") {
    fail("OKM1121", "headline belongs in select.");
  }
  if (name === "within" || name === "nearest") {
    emitVector(column, ref, name, value, sink, order);
    return;
  }
  if (name === "similar" || name === "wordSimilar") {
    emitTrigram(column, ref, name, value, sink);
    return;
  }
  assertOperatorFits(column, name);
  fail(
    "OKM1121",
    `${name} is not a value operator on ${column.field}. Use has, none, or every on a relation.`,
  );
}

function emitContainment(
  column: ColumnModel,
  ref: string,
  name: "contains" | "containedBy" | "overlaps",
  value: unknown,
  sink: Sink,
): void {
  assertOperatorFits(column, name);
  const mark = rangeMark(column.encode);
  // Element containment (`::subtype`) and range containment (`::rangetype`) compile to different SQL.
  if (name === "contains" && mark !== undefined && !isRangeShaped(value)) {
    sink.text(ref);
    sink.text(" @> ");
    sink.param(mark.encodeBound(value));
    sink.text("::");
    sink.text(mark.subtype);
    return;
  }
  const op = name === "contains" ? " @> " : name === "containedBy" ? " <@ " : " && ";
  sink.text(ref);
  sink.text(op);
  sink.param(column.encode(value));
  sink.text("::");
  sink.text(sqlType(column.dataType, column));
}

function emitRangeOp(
  column: ColumnModel,
  ref: string,
  name: "adjacent" | "before" | "after",
  value: unknown,
  sink: Sink,
): void {
  assertOperatorFits(column, name);
  const op = name === "adjacent" ? " -|- " : name === "before" ? " << " : " >> ";
  sink.text(ref);
  sink.text(op);
  sink.param(column.encode(value));
  sink.text("::");
  sink.text(sqlType(column.dataType, column));
}

function isRangeShaped(value: unknown): boolean {
  if (Array.isArray(value)) {
    if (value.length === 2 && !isRangeObject(value[0]) && !isRangeObject(value[1])) return true;
    return value.length > 0 && value.every((item) => isRangeObject(item));
  }
  return isRangeObject(value);
}

function isRangeObject(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) && "empty" in value;
}

function emitJsonKey(
  column: ColumnModel,
  ref: string,
  name: "hasKey" | "hasAnyKey",
  value: unknown,
  sink: Sink,
): void {
  assertOperatorFits(column, name);
  // The operator form, not `jsonb_exists`: a GIN index on the column serves `?` and `?|`
  // but never a function call. `pg_catalog` pins it, so a search_path cannot swap the operator.
  if (name === "hasKey") {
    if (typeof value !== "string") fail("OKM1121", `hasKey on ${column.field} needs a key.`);
    assertBoundText(value, `key on ${column.field}`);
    sink.text(ref);
    sink.text(" operator(pg_catalog.?) ");
    sink.param(value);
    return;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    fail("OKM1121", `hasAnyKey on ${column.field} needs a list of keys.`);
  }
  sink.text(ref);
  sink.text(" operator(pg_catalog.?|) ");
  sink.param(textArray(value, `key on ${column.field}`));
  sink.text("::text[]");
}

/**
 * A path segment `#>>` may read as an array index.
 *
 * Postgres reads it with `strtol`: optional leading blanks, an optional sign, then digits. A key
 * like that stays on `#>>`, because `->>` with a text key never indexes an array.
 */
const ARRAY_INDEX = /^\s*[+-]?\d+$/;

function emitPath(column: ColumnModel, ref: string, value: unknown, sink: Sink): void {
  assertOperatorFits(column, "path");
  if (!isRecord(value) || !Array.isArray(value.segments) || !isOperator(value.op)) {
    fail("OKM1121", `path on ${column.field} needs segments and a comparison.`);
  }
  const segments = value.segments;
  if (segments.length === 0 || segments.some((item) => typeof item !== "string")) {
    fail("OKM1121", `path on ${column.field} needs a list of segments.`);
  }
  const opName = operatorName(value.op);
  if (
    opName !== "eq" &&
    opName !== "lt" &&
    opName !== "lte" &&
    opName !== "gt" &&
    opName !== "gte"
  ) {
    fail("OKM1121", `path on ${column.field} compares with eq, lt, lte, gt, or gte.`);
  }
  const operand = operatorValue(value.op);
  const cast = pathCast(column, operand);
  const sql =
    opName === "eq"
      ? " = "
      : opName === "lt"
        ? " < "
        : opName === "lte"
          ? " <= "
          : opName === "gt"
            ? " > "
            : " >= ";
  const role = `path on ${column.field}`;
  sink.text("(");
  sink.text(ref);
  const only = segments.length === 1 ? segments[0] : undefined;
  if (typeof only === "string" && !ARRAY_INDEX.test(only)) {
    // One object key: `->>` is the operator an expression index on `(col ->> 'key')` serves.
    // `::text` pins the overload, because `->>` also takes an integer.
    assertBoundText(only, role);
    sink.text(" ->> ");
    sink.param(only);
    sink.text("::text)::");
  } else {
    sink.text(" #>> ");
    sink.param(textArray(segments, role));
    sink.text("::text[])::");
  }
  sink.text(cast);
  sink.text(sql);
  sink.param(pathParam(operand));
}

function pathCast(column: ColumnModel, operand: unknown): "numeric" | "boolean" | "text" {
  if (typeof operand === "number") return "numeric";
  if (typeof operand === "boolean") return "boolean";
  if (typeof operand === "string") return "text";
  fail("OKM1121", `path on ${column.field} compares a string, number, or boolean.`);
}

function pathParam(operand: unknown): string {
  if (typeof operand === "number") return String(operand);
  if (typeof operand === "boolean") return operand ? "true" : "false";
  if (typeof operand === "string") return operand;
  return "";
}

const MATCH_FN: Readonly<Record<string, string>> = {
  natural: "websearch_to_tsquery",
  "any-word": "plainto_tsquery",
  "all-words": "plainto_tsquery",
  phrase: "phraseto_tsquery",
  advanced: "to_tsquery",
};

type BoundQuery = {
  readonly fn: string;
  /** `any-word`: the `&` of `plainto_tsquery` becomes `|`. */
  readonly anyWord: boolean;
  readonly language: string | undefined;
  readonly query: string;
};

/**
 * The configuration as it is sent: a string as written, a `searchLanguage()`
 * value with the catalog schema.
 */
function configurationOf(
  table: Indexed,
  column: ColumnModel,
  value: unknown,
  label: string,
): string {
  if (typeof value === "string") {
    assertRegconfig(value);
    return value;
  }
  if (!isSearchLanguage(value)) {
    fail("OKM1121", `${label} on ${column.field} language must be a name such as english.`);
  }
  const { catalog, ns } = table.model;
  return `${quote(catalog ?? ns)}.${quote(value.name)}`;
}

/**
 * Reads the operand `matches` and `relevance` store.
 *
 * One reader, so both helpers and `search` emit the same function.
 *
 * @param column - Field being searched
 * @param value - Operand the helper stored
 * @param label - `matches` or `relevance`, for the error
 * @returns The SQL function, the language, and the text
 */
function readMatch(table: Indexed, column: ColumnModel, value: unknown, label: string): BoundQuery {
  if (!isRecord(value) || typeof value.query !== "string" || value.query.length === 0) {
    fail("OKM1121", `${label} on ${column.field} needs text to look for.`);
  }
  assertNoControl(value.query, `${label} on ${column.field}`);
  const match = value.match ?? "natural";
  const fn = typeof match === "string" ? MATCH_FN[match] : undefined;
  if (fn === undefined) {
    fail(
      "OKM1121",
      `${label} on ${column.field} match must be natural, any-word, all-words, phrase, or advanced.`,
    );
  }
  const anyWord = match === "any-word";
  if (value.language === undefined) {
    return { fn, anyWord, language: undefined, query: value.query };
  }
  const language = configurationOf(table, column, value.language, label);
  return { fn, anyWord, language, query: value.query };
}

/**
 * Writes the query `matches`, `relevance`, and `headline` share.
 *
 * The function and the language parameter are text the sink keys, so two
 * matches do not share a cached statement.
 *
 * `any-word` rewrites the text of the parsed query, not the caller's text,
 * which stays one bound parameter. `plainto_tsquery` joins its words with
 * ` & ` only, and the cast back does not normalize the words again.
 *
 * @param sink - Statement builder
 * @param query - Function, language, and text
 */
function emitTsquery(sink: Sink, query: BoundQuery): void {
  if (query.anyWord) sink.text("replace(");
  sink.text(query.fn);
  sink.text("(");
  if (query.language !== undefined) {
    sink.param(query.language);
    sink.text("::regconfig, ");
  }
  sink.param(query.query);
  sink.text(")");
  if (query.anyWord) sink.text("::text, ' & ', ' | ')::tsquery");
}

function emitMatches(
  table: Indexed,
  column: ColumnModel,
  ref: string,
  value: unknown,
  sink: Sink,
): void {
  assertOperatorFits(column, "matches");
  sink.text(ref);
  sink.text(" @@ ");
  emitTsquery(sink, readMatch(table, column, value, "matches"));
}

function emitRelevance(
  table: Indexed,
  column: ColumnModel,
  ref: string,
  value: unknown,
  sink: Sink,
): void {
  assertOperatorFits(column, "relevance");
  const rank = isRecord(value) ? value.rank : undefined;
  if (rank !== undefined && rank !== "cover") {
    fail("OKM1121", `relevance on ${column.field} rank must be "cover".`);
  }
  sink.text(rank === "cover" ? "ts_rank_cd(" : "ts_rank(");
  sink.text(ref);
  // A scalar subquery is planned once, so a generic plan does not parse the text for each row.
  sink.text(", (select ");
  emitTsquery(sink, readMatch(table, column, value, "relevance"));
  sink.text("))");
}

function emitTrigram(
  column: ColumnModel,
  ref: string,
  name: "similar" | "wordSimilar",
  value: unknown,
  sink: Sink,
): void {
  if (!isRecord(value) || typeof value.query !== "string" || typeof value.schema !== "string") {
    fail("OKM1121", `${name} on ${column.field} needs query text.`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.schema)) {
    fail("OKM1121", `${name} on ${column.field} needs an extension schema name.`);
  }
  sink.text(ref);
  sink.text(" operator(");
  sink.text(quote(value.schema));
  // The column stays on the left. `%>` asks whether the query is similar to a
  // word inside the column, and a GIN or GiST `*_trgm_ops` index serves that form.
  sink.text(name === "similar" ? ".%) " : ".%>) ");
  sink.param(value.query);
}

const VECTOR_OPERATORS = { cosine: "<=>", l2: "<->", ip: "<#>" } as const;

/**
 * Compiles `within` and `nearest`.
 *
 * Both use the column's operator. `nearest` sorts ascending, on the same arm
 * as `relevance`. The query length must match the column.
 *
 * @param column - Vector or halfvec column
 * @param ref - SQL reference, already quoted
 * @param name - `within` or `nearest`
 * @param value - Encoded query
 * @param sink - Statement builder
 * @param order - Set when the operator is an `orderBy` value
 */
function emitVector(
  column: ColumnModel,
  ref: string,
  name: "within" | "nearest",
  value: unknown,
  sink: Sink,
  order?: true,
): void {
  if (name === "within" && order === true) {
    fail("OKM1121", `within on ${column.field} belongs in where.`);
  }
  if (name === "nearest" && order !== true) {
    fail("OKM1121", `nearest on ${column.field} belongs in orderBy.`);
  }
  const query = readVector(column, name, value);
  sink.text(ref);
  sink.text(" operator(");
  sink.text(quote(query.schema));
  sink.text(".");
  sink.text(VECTOR_OPERATORS[query.metric]);
  sink.text(") ");
  sink.param(query.text);
  if (name === "within") {
    sink.text(" <= ");
    sink.param(String(query.max));
    return;
  }
  sink.text(" asc");
}

/**
 * Reads an encoded vector query and checks it against the column.
 *
 * @param column - Field being filtered or ordered
 * @param name - `within` or `nearest`
 * @param value - Operand the helper stored
 * @returns The query, including `max` for `within`
 */
function readVector(
  column: ColumnModel,
  name: "within" | "nearest",
  value: unknown,
): {
  readonly text: string;
  readonly metric: "cosine" | "l2" | "ip";
  readonly schema: string;
  readonly max: number;
} {
  if (
    !isRecord(value) ||
    typeof value.text !== "string" ||
    typeof value.schema !== "string" ||
    typeof value.dims !== "number" ||
    (value.metric !== "cosine" && value.metric !== "l2" && value.metric !== "ip")
  ) {
    fail("OKM1121", `${name} on ${column.field} needs an encoded vector.`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.schema)) {
    fail("OKM1121", `${name} on ${column.field} needs an extension schema name.`);
  }
  const width = /^(?:vector|halfvec)\((\d+)\)$/.exec(column.dataType);
  if (width === null) {
    fail("OKM1124", `${name} on ${column.field} needs a vector or halfvec column.`);
  }
  if (Number(width[1]) !== value.dims) {
    rejected(
      `${name} on ${column.field} has ${String(value.dims)} dimensions and the column has ${width[1] ?? ""}.`,
    );
  }
  const max = name === "within" ? value.max : 0;
  if (name === "within" && (typeof max !== "number" || !Number.isFinite(max))) {
    fail("OKM1121", `within on ${column.field} needs a finite max.`);
  }
  return {
    text: value.text,
    metric: value.metric,
    schema: value.schema,
    max: typeof max === "number" ? max : 0,
  };
}

/**
 * Writes `<->` or `similarity(column, query)`.
 *
 * `distance` sorts ascending, so the closest row is first, and a GiST
 * trigram index can serve that order. `similarity` sorts descending.
 * Neither belongs in `where`.
 *
 * @param column - Text column
 * @param ref - SQL reference, already quoted
 * @param name - `distance` or `similarity`
 * @param value - Query and extension schema
 * @param sink - Statement builder
 * @param order - Set when the operator is an `orderBy` value
 */
function emitTrigramScore(
  column: ColumnModel,
  ref: string,
  name: "distance" | "similarity",
  value: unknown,
  sink: Sink,
  order?: true,
): void {
  if (order !== true) {
    fail("OKM1121", `${name} on ${column.field} belongs in orderBy or select.`);
  }
  assertTrigramText(column, name);
  if (name === "distance") writeDistance(sink, ref, value, column.field);
  else writeSimilarity(sink, ref, value, column.field);
  sink.text(name === "distance" ? " asc" : " desc");
}

/**
 * Refuses a trigram score on a column that is not text.
 *
 * @param column - Field being scored
 * @param name - `distance` or `similarity`
 */
function assertTrigramText(column: ColumnModel, name: "distance" | "similarity"): void {
  if (!isTextColumn(column.dataType)) {
    fail("OKM1124", `${name} on ${column.field} needs a text column.`);
  }
}

/**
 * Reads the query and schema a trigram value stores.
 *
 * @param value - Operand the helper stored
 * @param name - Operator name, for the error
 * @param field - Column name, for the error
 * @returns The query and the extension schema
 */
function readTrigramScore(
  value: unknown,
  name: string,
  field: string,
): { readonly query: string; readonly schema: string } {
  if (!isRecord(value) || typeof value.query !== "string" || typeof value.schema !== "string") {
    fail("OKM1121", `${name} on ${field} needs query text.`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.schema)) {
    fail("OKM1121", `${name} on ${field} needs an extension schema name.`);
  }
  return { query: value.query, schema: value.schema };
}

/**
 * Writes `ref operator("schema".<->) $n`.
 *
 * @param sink - Statement builder
 * @param ref - SQL reference, already quoted
 * @param value - Query and extension schema
 * @param field - Column name, for the error
 */
function writeDistance(sink: Sink, ref: string, value: unknown, field: string): void {
  const trigram = readTrigramScore(value, "distance", field);
  sink.text(ref);
  sink.text(" operator(");
  sink.text(quote(trigram.schema));
  sink.text(".<->) ");
  sink.param(trigram.query);
}

/**
 * Writes `similarity(ref, $n)`. The function name is unqualified, as `pg_trgm` installs it.
 *
 * @param sink - Statement builder
 * @param ref - SQL reference, already quoted
 * @param value - Query and extension schema
 * @param field - Column name, for the error
 */
function writeSimilarity(sink: Sink, ref: string, value: unknown, field: string): void {
  const trigram = readTrigramScore(value, "similarity", field);
  sink.text("similarity(");
  sink.text(ref);
  sink.text(", ");
  sink.param(trigram.query);
  sink.text(")");
}

/**
 * Writes one object `select`: `true` keeps the column, and a distance,
 * similarity, or headline value is projected under its key.
 *
 * An alias that is not a column takes the one text column in `where` or
 * `orderBy` whose trigram query equals this one.
 *
 * @param table - The read's table
 * @param call - The read
 * @param sink - Statement builder. The planner passes a sink that keys the text
 * @param outputs - Decode slots. Absent while the cache key is built
 * @returns How many columns were written
 */
function emitSelectValues(
  table: Indexed,
  call: ReadCall,
  sink: Sink,
  outputs: Built | undefined,
): number {
  const select = call.select;
  if (!isRecord(select)) fail("OKM1121", "select values must be an object.");
  const keys = Object.keys(select);
  if (keys.length === 0) fail("OKM1121", "select needs one field.");
  let column = 0;
  for (const key of keys) {
    const entry = select[key];
    if (entry === undefined) continue;
    if (column > 0) sink.text(", ");
    if (entry === true) {
      const field = table.columns.get(key);
      if (field === undefined) unknownField(table, key);
      refuseHidden(field);
      sink.text(projectExpr(`t.${quote(field.sql)}`, field.dataType, field.encode));
      outputs?.fields.push({ key, at: column, decode: field.decode });
      column += 1;
      continue;
    }
    if (!isOperator(entry)) fail("OKM1121", `select ${key} must be true or a value.`);
    const name = operatorName(entry);
    if (name === "distance" || name === "similarity") {
      const scored = scoreColumn(table, call, key, entry);
      const ref = `t.${quote(scored.sql)}`;
      if (name === "distance") writeDistance(sink, ref, operatorValue(entry), scored.field);
      else writeSimilarity(sink, ref, operatorValue(entry), scored.field);
      sink.text(" as ");
      sink.text(quote(key));
      outputs?.fields.push({ key, at: column, decode: decodeSqlNumber });
      column += 1;
      continue;
    }
    if (name === "headline") {
      writeHeadline(table, sink, key, operatorValue(entry));
      outputs?.fields.push({ key, at: column, decode: undefined });
      column += 1;
      continue;
    }
    fail("OKM1121", `select ${key} cannot hold ${name}.`);
  }
  if (column === 0) fail("OKM1121", "select needs one field.");
  return column;
}

/**
 * The text column a score refers to.
 *
 * The select key wins when it is a column. Otherwise the query string has to
 * appear on exactly one trigram column in `where` or `orderBy`.
 *
 * @param table - The read's table
 * @param call - The read
 * @param key - Select key
 * @param op - The distance or similarity value
 * @returns The column to score
 */
function scoreColumn(
  table: Indexed,
  call: ReadCall,
  key: string,
  op: Parameters<typeof operatorName>[0],
): ColumnModel {
  const named = table.columns.get(key);
  const column = named ?? inferredColumn(table, call, op);
  assertTrigramText(column, operatorName(op) === "distance" ? "distance" : "similarity");
  refuseHidden(column);
  return column;
}

/**
 * Finds the one trigram column whose query equals this score.
 *
 * @param table - The read's table
 * @param call - The read
 * @param op - The distance or similarity value
 * @returns That column
 */
function inferredColumn(
  table: Indexed,
  call: ReadCall,
  op: Parameters<typeof operatorName>[0],
): ColumnModel {
  const stored = operatorValue(op);
  const query = isRecord(stored) && typeof stored.query === "string" ? stored.query : undefined;
  const found = new Set<string>();
  if (query !== undefined) {
    collectTrigram(call.where, query, found);
    collectTrigram(call.orderBy, query, found);
  }
  if (found.size !== 1 || query === undefined) {
    fail(
      "OKM1121",
      `${operatorName(op)} needs the column it scores. Name that column in select, or pair it with one where or orderBy on the same query.`,
    );
  }
  const field = [...found][0];
  if (field === undefined) {
    fail("OKM1121", `${operatorName(op)} needs the column it scores.`);
  }
  const column = table.columns.get(field);
  if (column === undefined) unknownField(table, field);
  return column;
}

/**
 * Collects trigram columns whose stored query equals `query`.
 *
 * One level of `and` / `or` is walked. A deeper nest is left alone.
 *
 * @param node - A where or orderBy value
 * @param query - The score's query string
 * @param into - Column names
 */
function collectTrigram(node: unknown, query: string, into: Set<string>): void {
  if (isOperator(node)) {
    const name = operatorName(node);
    if (name === "and" || name === "or") {
      const branches = operatorValue(node);
      if (Array.isArray(branches)) {
        for (const branch of branches) collectTrigram(branch, query, into);
      }
    }
    return;
  }
  if (!isRecord(node)) return;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (!isOperator(value)) continue;
    const name = operatorName(value);
    if (name === "and" || name === "or") {
      collectTrigram(value, query, into);
      continue;
    }
    if (
      name !== "similar" &&
      name !== "wordSimilar" &&
      name !== "distance" &&
      name !== "similarity"
    ) {
      continue;
    }
    const stored = operatorValue(value);
    if (isRecord(stored) && stored.query === query) into.add(key);
  }
}

/**
 * Writes `ts_headline` and aliases it to the select key.
 *
 * The configuration is the language `matches` stored. When that language was
 * omitted, the function is `current_setting('default_text_search_config')`,
 * which is the configuration `websearch_to_tsquery` reads. The tsquery is
 * the same function and the same arguments `matches` emits.
 *
 * @param table - The read's table
 * @param sink - Statement builder
 * @param key - Select key, used as the result name
 * @param value - Column, match, and options
 */
function writeHeadline(table: Indexed, sink: Sink, key: string, value: unknown): void {
  if (!isRecord(value) || typeof value.column !== "string") {
    fail("OKM1121", "headline needs a column name and matches().");
  }
  const column = table.columns.get(value.column);
  if (column === undefined) unknownField(table, value.column);
  refuseHidden(column);
  if (!isTextColumn(column.dataType)) {
    fail("OKM1124", `headline on ${column.field} needs a text column.`);
  }
  const match = readMatch(table, column, value.match, "headline");
  const options = headlineOptionText(value.options);
  sink.text("ts_headline(");
  if (match.language === undefined) {
    sink.text("current_setting('default_text_search_config')::regconfig, ");
  } else {
    sink.param(match.language);
    sink.text("::regconfig, ");
  }
  sink.text("t.");
  sink.text(quote(column.sql));
  sink.text(", ");
  emitTsquery(sink, match);
  if (options !== undefined) {
    sink.text(", ");
    sink.param(options);
  }
  sink.text(") as ");
  sink.text(quote(key));
}

/**
 * The option string `ts_headline` parses, or `undefined` when nothing was set.
 *
 * Selectors are single-quoted. A quote inside one is doubled and a backslash
 * is doubled, which is what Postgres reads back. Integers stay bare. The order
 * is StartSel, StopSel, MaxWords, MinWords, MaxFragments. This stays in the
 * operator module so a query that never highlights does not load `headline`.
 *
 * @param value - Stored options, or `undefined`
 * @returns The bound parameter text
 */
function headlineOptionText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail("OKM1121", "headline options must be an object.");
  const parts: string[] = [];
  const startSel = optionText(value.startSel, "startSel");
  const stopSel = optionText(value.stopSel, "stopSel");
  const maxWords = optionInt(value.maxWords, "maxWords", 1);
  const minWords = optionInt(value.minWords, "minWords", 1);
  const maxFragments = optionInt(value.maxFragments, "maxFragments", 0);
  const min = minWords ?? 15;
  const max = maxWords ?? 35;
  if (min >= max) fail("OKM1121", "headline minWords must be less than maxWords.");
  if (startSel !== undefined) parts.push(`StartSel=${quoteOption(startSel)}`);
  if (stopSel !== undefined) parts.push(`StopSel=${quoteOption(stopSel)}`);
  if (maxWords !== undefined) parts.push(`MaxWords=${String(maxWords)}`);
  if (minWords !== undefined) parts.push(`MinWords=${String(minWords)}`);
  if (maxFragments !== undefined) parts.push(`MaxFragments=${String(maxFragments)}`);
  return parts.length === 0 ? undefined : parts.join(", ");
}

/**
 * Reads a selector stored on a headline value.
 *
 * @param value - The field, or `undefined`
 * @param name - Option name
 * @returns The string, or `undefined` when it was omitted
 */
function optionText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 32_767) {
    fail("OKM1121", `headline ${name} must be a string of at most 32767 characters.`);
  }
  return value;
}

/**
 * Reads an integer stored on a headline value.
 *
 * @param value - The field, or `undefined`
 * @param name - Option name
 * @param min - Smallest accepted integer
 * @returns The integer, or `undefined` when it was omitted
 */
function optionInt(value: unknown, name: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > 2_147_483_647
  ) {
    fail("OKM1121", `headline ${name} must be an integer of at least ${String(min)}.`);
  }
  return value;
}

/**
 * Quotes one headline selector.
 *
 * @param value - The selector text
 * @returns A single-quoted token
 */
function quoteOption(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}

installOperatorSql(emitStructured);
installSelectValues(emitSelectValues);
