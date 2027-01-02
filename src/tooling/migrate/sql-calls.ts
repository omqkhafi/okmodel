/**
 * The function calls SQL text makes: each name followed by `(`, outside strings and comments.
 *
 * It reads text and resolves nothing. `okm pull` uses it to place a handle where PostgreSQL
 * recorded a call, and to find the calls of a body PostgreSQL stores as a string and would not
 * parse.
 */

import { blockComment, lineCommentEnd, literalAt, takeIdent } from "../../dialects/sql-scan.js";

/** One `name(` in a text. */
export type CallSite = {
  /** Where the name starts, after any schema. */
  readonly start: number;
  /** Just after the name. */
  readonly end: number;
  /** The schema before the dot, as PostgreSQL reads it. */
  readonly schema?: string;
  /** The name as PostgreSQL reads it: an unquoted one is folded to lower case. */
  readonly name: string;
  readonly quoted: boolean;
  /** Arguments written between the parentheses. */
  readonly args: number;
};

type Name = { readonly name: string; readonly end: number; readonly quoted: boolean };

const BARE = /[\p{L}_][\p{L}\p{M}\p{N}_$]*/uy;

/** After these, `name (` is a relation or an alias with its columns, not a call. */
const NOT_BEFORE_CALL = new Set(["as", "into", "references", "table", "with"]);

function nameAt(sql: string, index: number): Name | undefined {
  if (sql[index] === '"') {
    const quoted = takeIdent(sql, index + 1);
    if (quoted.open) return undefined;
    const name = sql.slice(index + 1, quoted.index - 1).replaceAll('""', '"');
    return { name, end: quoted.index, quoted: true };
  }
  BARE.lastIndex = index;
  const word = BARE.exec(sql)?.[0];
  if (word === undefined) return undefined;
  const name = word.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return { name, end: index + word.length, quoted: false };
}

/** The next character that is not white space or part of a comment. */
function pastTrivia(sql: string, index: number): number {
  let next = index;
  while (next < sql.length) {
    if (sql.startsWith("--", next)) next = lineCommentEnd(sql, next + 2);
    else if (sql.startsWith("/*", next)) next = blockComment(sql, next + 2).index;
    else if (/\s/.test(sql[next] ?? "")) next += 1;
    else break;
  }
  return next;
}

/** The arguments between the `(` at `open` and its `)`. */
function argumentCount(sql: string, open: number): number {
  let depth = 0;
  let commas = 0;
  let index = pastTrivia(sql, open + 1);
  if (sql[index] === ")") return 0;
  while (index < sql.length) {
    const quote = literalAt(sql, index);
    if (quote !== undefined) {
      index = quote.index;
      continue;
    }
    const after = pastTrivia(sql, index);
    if (after > index) {
      index = after;
      continue;
    }
    const char = sql[index];
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" && depth === 0) break;
    else if (char === ")" || char === "]") depth -= 1;
    else if (char === "," && depth === 0) commas += 1;
    index += 1;
  }
  return commas + 1;
}

/**
 * Every call the text writes, in order.
 *
 * @param sql - An expression, a query, or a function body
 * @returns The sites. A builtin is a site too: the caller knows which names it declares
 */
export function callSites(sql: string): readonly CallSite[] {
  const sites: CallSite[] = [];
  let index = 0;
  let before = "";
  while (index < sql.length) {
    const after = pastTrivia(sql, index);
    if (after > index) {
      index = after;
      continue;
    }
    const first = nameAt(sql, index);
    // `E'...'` starts like a name and is a string.
    const literal = literalAt(sql, index);
    if (first === undefined || (literal !== undefined && sql[index] !== '"')) {
      index = literal === undefined ? index + 1 : literal.index;
      before = "";
      continue;
    }
    let schema: string | undefined;
    let last = first;
    let start = index;
    for (;;) {
      const dot = pastTrivia(sql, last.end);
      if (sql[dot] !== ".") break;
      const at = pastTrivia(sql, dot + 1);
      const next = nameAt(sql, at);
      if (next === undefined) break;
      schema = last.name;
      last = next;
      start = at;
    }
    const open = pastTrivia(sql, last.end);
    if (sql[open] === "(" && !NOT_BEFORE_CALL.has(before)) {
      sites.push({
        start,
        end: last.end,
        ...(schema === undefined ? {} : { schema }),
        name: last.name,
        quoted: last.quoted,
        args: argumentCount(sql, open),
      });
    }
    before = last.quoted ? "" : last.name;
    index = last.end;
  }
  return sites;
}
