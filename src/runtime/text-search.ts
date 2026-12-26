/**
 * `search` on `find` and `count`.
 *
 * Loaded on the first call that passes `search`. It rewrites the call into
 * `matches` and, when `find` has no `orderBy`, `relevance` plus the primary
 * key. The SQL compiler is the one those helpers already use.
 */

import { throwNamed } from "../contracts/error.js";
import { closedKeys } from "../contracts/option.js";
import type { ColumnModel, QuerySchema } from "../dialects/pg/model.js";
import { assertNoControl } from "../dialects/pg/operator-fit.js";
import {
  isOperator,
  operatorName,
  operatorValue,
  tag,
  type SearchMatch,
} from "../dialects/pg/operators.js";
import {
  isSearchLanguage,
  MATCHES,
  searchValue,
  type SearchOptions,
} from "../dialects/pg/ops/search-query.js";
import { absentTable, fail, indexes, isRecord, list, type Indexed, type ReadCall } from "./plan.js";

const SEARCH_KEYS = ["for", "in", "match", "language"] as const;

/**
 * Rewrites `search` into `matches` and `relevance`.
 *
 * `count` keeps the caller's order, which it does not emit. An explicit
 * `orderBy` on `find` replaces the automatic ranking.
 *
 * @param schema - Connected schema
 * @param call - The read, with `search` set
 * @returns The same read, without `search`
 */
export function applyTextSearch(schema: QuerySchema, call: ReadCall): ReadCall {
  const table = indexes(schema).get(call.table);
  if (table === undefined) absentTable(schema, call.table);
  const spec = parseSearch(table, call.search);
  const options = { match: spec.match, language: spec.language };
  const where = withMatch(call.where, spec.column.field, spec.text, options);
  const orderBy =
    call.op === "find" && call.orderBy === undefined
      ? ranked(table, spec.column.field, spec.text, options)
      : call.orderBy;
  const { search: dropped, ...rest } = call;
  void dropped;
  return {
    ...rest,
    where,
    ...(orderBy !== undefined ? { orderBy } : {}),
  };
}

type Spec = {
  readonly text: string;
  readonly column: ColumnModel;
  readonly match: SearchMatch;
  readonly language: SearchOptions["language"];
};

function parseSearch(table: Indexed, search: unknown): Spec {
  if (typeof search === "string") {
    return { text: textOf(search), column: columnFor(table, undefined), ...natural() };
  }
  if (!isRecord(search)) {
    fail(
      "OKM1120",
      "search needs the text to look for, or { for, in, match, language }.",
      "Pass a string, or search: { for, in }.",
    );
  }
  closedKeys("search", search, SEARCH_KEYS);
  if (typeof search.for !== "string") {
    fail("OKM1120", "search.for needs text to look for.", "Set for to the text you want to find.");
  }
  const named = search.in;
  if (named !== undefined && typeof named !== "string") {
    fail("OKM1120", "search.in names the column to search.", "Set in to a column name.");
  }
  return {
    text: textOf(search.for),
    column: columnFor(table, named),
    match: matchOf(search.match),
    language: languageOf(search.language),
  };
}

function natural(): { readonly match: SearchMatch; readonly language: undefined } {
  return { match: "natural", language: undefined };
}

function textOf(text: string): string {
  if (text.length === 0) {
    fail("OKM1120", "search needs text to look for.", "Pass the words you want to find.");
  }
  assertNoControl(text, "search");
  return text;
}

function matchOf(value: unknown): SearchMatch {
  if (value === undefined) return "natural";
  if (typeof value === "string" && isMatch(value)) return value;
  fail(
    "OKM1120",
    "search.match must be natural, any-word, all-words, phrase, or advanced.",
    "Use natural, any-word, all-words, phrase, or advanced.",
  );
}

function isMatch(value: string): value is SearchMatch {
  return (MATCHES as readonly string[]).includes(value);
}

function languageOf(value: unknown): SearchOptions["language"] {
  if (value === undefined) return undefined;
  if (typeof value !== "string" && !isSearchLanguage(value)) {
    fail(
      "OKM1120",
      "search.language must be a text search language such as english.",
      "Pass a language name such as english, or leave it out.",
    );
  }
  return value;
}

function columnFor(table: Indexed, name: string | undefined): ColumnModel {
  const columns = searchable(table);
  const names = columns.map((column) => column.field);
  if (name === undefined) {
    const only = columns[0];
    if (columns.length === 1 && only !== undefined) return only;
    if (columns.length === 0) {
      const hidden = hiddenSearch(table);
      const hiddenNames = hidden.map((column) => column.field);
      if (hiddenNames.length > 0) refuseSearchHidden(hiddenNames);
      fail(
        "OKM1120",
        `Table ${table.model.name} has no column you can search.`,
        `Add a t.tsvector() column to ${table.model.name}, or filter with contains() on a text column.`,
      );
    }
    fail(
      "OKM1120",
      `Table ${table.model.name} has more than one column you can search. Name one with search: { for, in }. Columns: ${list(names)}.`,
      `Set in to one of: ${list(names)}.`,
    );
  }
  const column = table.columns.get(name);
  if (column === undefined) {
    throwNamed(
      "OKM1120",
      name,
      names,
      `Column ${name} is not on ${table.model.name}. Columns you can search: ${list(names)}.`,
      `Name a tsvector column of ${table.model.name}.`,
    );
  }
  if (column.dataType !== "tsvector") {
    fail(
      "OKM1120",
      `Column ${name} cannot be searched. Columns you can search: ${list(names)}.`,
      names.length === 0
        ? "This table has no column you can search."
        : `Search one of: ${list(names)}.`,
    );
  }
  if (column.hidden === true) refuseSearchHidden([column.field]);
  return column;
}

function searchable(table: Indexed): ColumnModel[] {
  const found: ColumnModel[] = [];
  for (const column of table.model.columns) {
    if (column.dataType === "tsvector" && column.hidden !== true) found.push(column);
  }
  return found;
}

/** tsvector columns closed by `.hidden()` with no `filterable` opt-in. */
function hiddenSearch(table: Indexed): ColumnModel[] {
  const found: ColumnModel[] = [];
  for (const column of table.model.columns) {
    if (column.dataType === "tsvector" && column.hidden === true) found.push(column);
  }
  return found;
}

/**
 * Refuses a search of a plain hidden column and names the opt-in.
 *
 * @param fields - Hidden search columns the caller hit
 */
function refuseSearchHidden(fields: readonly string[]): never {
  const only = fields.length === 1 ? fields[0] : undefined;
  const named = only !== undefined ? `Field ${only} is` : `Fields ${list(fields)} are`;
  const target = only !== undefined ? "it" : "them";
  fail(
    "OKM1120",
    `${named} hidden. Call hidden({ filterable: true }) to search ${target}.`,
    `Declare the column .hidden({ filterable: true }) to search ${target}, or search another column.`,
  );
}

function withMatch(
  where: unknown,
  field: string,
  text: string,
  options: { readonly match: SearchMatch; readonly language: SearchOptions["language"] },
): unknown {
  const filter = { [field]: tag("matches", searchValue(text, passed(options))) };
  if (where === undefined) return filter;
  if (isOperator(where) && operatorName(where) === "and") {
    const branches = operatorValue(where);
    if (Array.isArray(branches)) return tag("and", [...branches, filter]);
  }
  return tag("and", [where, filter]);
}

function ranked(
  table: Indexed,
  field: string,
  text: string,
  options: { readonly match: SearchMatch; readonly language: SearchOptions["language"] },
): Record<string, unknown> {
  const order: Record<string, unknown> = {
    [field]: tag("relevance", searchValue(text, passed(options))),
  };
  for (const key of table.model.primary) {
    if (!Object.hasOwn(order, key)) order[key] = "asc";
  }
  return order;
}

function passed(options: {
  readonly match: SearchMatch;
  readonly language: SearchOptions["language"];
}): SearchOptions {
  if (options.language === undefined) return { match: options.match };
  return { match: options.match, language: options.language };
}
