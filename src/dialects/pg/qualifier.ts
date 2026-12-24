/**
 * Renaming the schema of a `schema.name` reference.
 *
 * Kept apart from `sql-scan.ts`, which the runtime loads and these callers do not.
 */

import { blockComment, isEscapeString, lineCommentEnd, literalAt, takeIdent } from "../sql-scan.js";

/** An identifier at a position: the name Postgres reads, and the index after it. */
type NameRead = { readonly name: string; readonly end: number };

const BARE_NAME = /[\p{L}_][\p{L}\p{M}\p{N}_$]*/uy;

function identifierAt(sql: string, index: number): NameRead | undefined {
  if (sql[index] === '"') {
    const quoted = takeIdent(sql, index + 1);
    if (quoted.open) return undefined;
    return {
      name: sql.slice(index + 1, quoted.index - 1).replaceAll('""', '"'),
      end: quoted.index,
    };
  }
  BARE_NAME.lastIndex = index;
  const word = BARE_NAME.exec(sql)?.[0];
  if (word === undefined) return undefined;
  return {
    name: word.replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
    end: index + word.length,
  };
}

/** Index of the next character that is not white space or part of a comment. */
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

/**
 * Rewrites the schema of each `schema.name` in a statement or a query.
 *
 * Both parts are read as identifiers, quoted or not, so `app.n` and `"app"."n"` are one
 * reference. A string, a dollar quote, and a comment keep their text. In `a.b.c` only `a.b`
 * is offered.
 *
 * @param sql - SQL text
 * @param rename - The text that replaces the schema, already quoted, or `undefined` to keep it
 * @returns `sql` with each renamed schema
 */
export function renameQualifiers(
  sql: string,
  rename: (schema: string, name: string) => string | undefined,
): string {
  let out = "";
  let copied = 0;
  let index = 0;
  // True after a `.`: the next name is a member of what stands before it, not a schema.
  let member = false;
  while (index < sql.length) {
    const after = pastTrivia(sql, index);
    if (after > index) {
      index = after;
      continue;
    }
    const read = identifierAt(sql, index);
    // `E'...'` starts like a name, and is a string.
    if (read === undefined || isEscapeString(sql, index)) {
      const literal = literalAt(sql, index);
      member = sql[index] === ".";
      index = literal === undefined ? index + 1 : literal.index;
      continue;
    }
    const dot = pastTrivia(sql, read.end);
    if (!member && sql[dot] === ".") {
      const second = identifierAt(sql, pastTrivia(sql, dot + 1));
      const next = second === undefined ? undefined : rename(read.name, second.name);
      if (next !== undefined) {
        out += sql.slice(copied, index) + next;
        copied = read.end;
      }
    }
    member = false;
    index = read.end;
  }
  return out + sql.slice(copied);
}
