/**
 * Scans a routine body for transaction control.
 *
 * Strings, comments, and dollar quotes are skipped with the shared lexer.
 * The scan is the declaration check (OKM1551) and the exception-block
 * warning (OKM2126).
 */

import { blockComment, lineCommentEnd, literalAt } from "../../sql-scan.js";

/** What a body does with `COMMIT` and `ROLLBACK`. */
type RoutineControl = {
  /** The body contains `COMMIT` or `ROLLBACK` outside a string. */
  readonly commits: boolean;
  /** That statement sits inside an `EXCEPTION` handler. */
  readonly commitInException: boolean;
};

/**
 * Reports transaction control in a routine body.
 *
 * @param sql - Body text, or a whole `BEGIN ATOMIC` block
 * @returns Whether the body commits, and whether that commit is in a handler
 */
export function routineControl(sql: string): RoutineControl {
  const tokens = scan(sql);
  return {
    commits: tokens.some((token) => token.word === "commit" || token.word === "rollback"),
    commitInException: tokens.some(
      (token) => token.inException && (token.word === "commit" || token.word === "rollback"),
    ),
  };
}

type Token = { readonly word: string; readonly inException: boolean };

function scan(sql: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let exception = 0;
  let block = 0;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    if (char === "-" && sql[index + 1] === "-") {
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (char === "/" && sql[index + 1] === "*") {
      index = blockComment(sql, index + 2).index;
      continue;
    }
    const literal = literalAt(sql, index);
    if (literal !== undefined) {
      index = literal.index;
      continue;
    }
    if (!isWord(char)) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < sql.length && isWord(sql[index] ?? "")) index += 1;
    const word = sql.slice(start, index).toLowerCase();
    if (word === "begin") block += 1;
    if (word === "exception" && block > 0) exception += 1;
    if (word === "end" && block > 0) {
      block -= 1;
      if (exception > block) exception = block;
    }
    tokens.push({ word, inException: exception > 0 });
  }
  return tokens;
}

function isWord(char: string): boolean {
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_";
}
