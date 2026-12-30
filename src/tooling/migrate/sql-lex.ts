/**
 * Splits one migration step into statements.
 *
 * Comments are removed. A semicolon splits only at the top level.
 * `standard_conforming_strings` is on: a plain `'...'` ends on a single
 * quote, and `''` is one quote inside it. `E'...'` still treats a backslash
 * as an escape. A dollar quote runs until the same tag; a different tag
 * inside it is text, so `$outer$ ... $inner$ ... $inner$ ... $outer$` stays
 * one span. A `BEGIN ATOMIC` body of `CREATE FUNCTION` or `CREATE PROCEDURE`
 * stays in that statement: a semicolon inside it does not split, and
 * `CASE ... END` does not close the body. `BEGIN ATOMIC` elsewhere still
 * splits. An unterminated string, quoted identifier, block comment, dollar
 * quote, or atomic body is one opaque tail. A `U&"..."` name is written as the
 * plain name it means ({@link decodeUnicodeNames}), and one whose escape cannot
 * be read throws. Nothing else here throws.
 */

import {
  blockComment,
  decodeUnicodeNames,
  dollarAt,
  isEscapeString,
  isIdentCont,
  isIdentStart,
  lineCommentEnd,
  foldSqlWords,
  literalAt,
  takeDollar,
  takeIdent,
  takeQuoted,
} from "../../dialects/sql-scan.js";

/** Statements of `sql`, comments removed, with no trailing semicolon. */
export function sqlStatements(sql: string): readonly string[] {
  return scan(decodeUnicodeNames(sql)).statements;
}

/**
 * Whether `sql` still has an open quote or block comment.
 *
 * A line comment does not count: it ends at the newline or at the end.
 * An unclosed `BEGIN ATOMIC` routine body counts too.
 *
 * @param sql - Step text accumulated so far
 * @returns `true` when a later blank line is still inside that quote or body
 */
export function sqlQuoteOpen(sql: string): boolean {
  return scan(sql).open;
}

type Scan = {
  readonly statements: readonly string[];
  readonly open: boolean;
};

function scan(sql: string): Scan {
  const statements: string[] = [];
  const parts: string[] = [];
  let index = 0;
  let open = false;
  let atomic = 0;

  const flush = (): void => {
    const text = parts.join("").trim();
    parts.length = 0;
    if (text.length > 0) statements.push(text);
  };

  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      parts.push(" ");
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (sql.startsWith("/*", index)) {
      parts.push(" ");
      const block = blockComment(sql, index + 2);
      index = block.index;
      if (block.open) {
        open = true;
        break;
      }
      continue;
    }
    const quote = literalAt(sql, index);
    if (quote !== undefined) {
      parts.push(sql.slice(index, quote.index));
      index = quote.index;
      if (quote.open) {
        open = true;
        break;
      }
      continue;
    }
    const char = sql[index];
    if (char === ";") {
      if (atomic === 0) flush();
      else parts.push(";");
      index += 1;
      continue;
    }
    if (isIdentStart(sql.charCodeAt(index))) {
      const word = readWord(sql, index);
      const lower = word.toLowerCase();
      if (atomic > 0 && lower === "case") atomic += 1;
      else if (atomic > 0 && lower === "end") atomic -= 1;
      else if (lower === "begin" && nextWordIs(sql, index + word.length, "atomic")) {
        if (atomic > 0 || isRoutineHead(parts.join(""))) atomic += 1;
      }
      parts.push(word);
      index += word.length;
      continue;
    }
    parts.push(char ?? "");
    index += 1;
  }

  flush();
  return { statements, open: open || atomic > 0 };
}

/**
 * Transaction control in a migration step.
 *
 * Dollar-quoted bodies are scanned only for a `DO` block. `CREATE FUNCTION`
 * and `CREATE PROCEDURE` may commit inside their own body. A `BEGIN ATOMIC`
 * body stays one statement, so its `END` is not transaction control. A bare
 * `BEGIN` or `END` inside a `DO` body is plpgsql and is ignored. `ROLLBACK TO`
 * does not end the outer transaction.
 *
 * @param sql - Step text
 * @returns The command, or `undefined` when the step stays in one transaction
 */
export function transactionControl(sql: string): string | undefined {
  for (const statement of sqlStatements(sql)) {
    const top = controlWord(statement, false);
    if (top !== undefined) return top;
    if (!isDo(statement)) continue;
    for (const body of dollarBodies(statement)) {
      for (const inner of sqlStatements(body)) {
        const hit = controlWord(inner, true);
        if (hit !== undefined) return hit;
      }
    }
  }
  return undefined;
}

function isDo(statement: string): boolean {
  return /^do(?:\s|$)/i.test(statement.trim());
}

/** `[ WORK | TRANSACTION ] [ AND [ NO ] CHAIN ]`, the tail of COMMIT, ROLLBACK, ABORT, and END. */
const TX_TAIL = String.raw`(?:\s+(?:work|transaction))?(?:\s+and(?:\s+no)?\s+chain)?`;
const COMMIT = new RegExp(String.raw`^commit(?:${TX_TAIL}|\s+prepared\b.*)$`);
const ROLLBACK = new RegExp(String.raw`^rollback(?:${TX_TAIL}|\s+prepared\b.*)$`);
const ABORT = new RegExp(`^abort${TX_TAIL}$`);
const END = new RegExp(`^end${TX_TAIL}$`);

function controlWord(statement: string, insideBody: boolean): string | undefined {
  let text = foldSqlWords(statement).trim().replace(/\s+/g, " ");
  if (insideBody && /^begin(?:\s|$)/.test(text) && !/^begin\s+(?:work|transaction)\b/.test(text)) {
    text = text.replace(/^begin\s+/, "").trim();
    if (text.length === 0) return undefined;
  }
  if (COMMIT.test(text)) return "commit";
  if (ABORT.test(text)) return "abort";
  if (ROLLBACK.test(text)) return "rollback";
  if (/^prepare\s+transaction\b/.test(text)) return "prepare transaction";
  if (/^start\s+transaction\b/.test(text)) return "start transaction";
  if (/^begin(?:\s+(?:work|transaction)\b.*)?$/.test(text) || /^begin\s+\S/.test(text)) {
    if (insideBody && !/^begin\s+(?:work|transaction)\b/.test(text)) return undefined;
    return "begin";
  }
  if (END.test(text)) {
    if (insideBody && text === "end") return undefined;
    return "end";
  }
  return undefined;
}

function dollarBodies(sql: string): readonly string[] {
  const bodies: string[] = [];
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (sql.startsWith("/*", index)) {
      index = blockComment(sql, index + 2).index;
      continue;
    }
    if (isEscapeString(sql, index)) {
      index = takeQuoted(sql, index + 2, true).index;
      continue;
    }
    if (sql[index] === "'") {
      index = takeQuoted(sql, index + 1, false).index;
      continue;
    }
    if (sql[index] === '"') {
      index = takeIdent(sql, index + 1).index;
      continue;
    }
    const dollar = dollarAt(sql, index);
    if (dollar !== undefined) {
      const closed = takeDollar(sql, dollar);
      if (!closed.open) {
        const closer = `$${dollar.tag}$`.length;
        bodies.push(sql.slice(dollar.end, closed.index - closer));
      }
      index = closed.index;
      continue;
    }
    index += 1;
  }
  return bodies;
}

function readWord(sql: string, index: number): string {
  let cursor = index + 1;
  while (isIdentCont(sql.charCodeAt(cursor))) cursor += 1;
  return sql.slice(index, cursor);
}

function nextWordIs(sql: string, index: number, expected: string): boolean {
  const at = skipTrivia(sql, index);
  if (!isIdentStart(sql.charCodeAt(at))) return false;
  return readWord(sql, at).toLowerCase() === expected;
}

function skipTrivia(sql: string, index: number): number {
  while (index < sql.length) {
    const code = sql.charCodeAt(index);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      index += 1;
      continue;
    }
    if (sql.startsWith("--", index)) {
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const block = blockComment(sql, index + 2);
      if (block.open) return sql.length;
      index = block.index;
      continue;
    }
    return index;
  }
  return index;
}

function isRoutineHead(text: string): boolean {
  return /^create(?:\s+or\s+replace)?\s+(?:function|procedure)\b/i.test(
    text.replace(/\s+/g, " ").trim(),
  );
}

/** One identifier {@link sqlIdentifiers} found outside a string or a comment. */
type SqlName = {
  /** Spelling as written. A quoted name is unescaped. An unquoted name is not folded. */
  readonly text: string;
  /** True when the name was a double-quoted identifier. */
  readonly quoted: boolean;
};

/**
 * Identifiers outside comments, strings, and dollar quotes.
 *
 * The quote rules are the same ones {@link sqlStatements} uses. A name inside
 * a string or a dollar quote is not a match: Postgres still resolves
 * `'notes'::regclass`, and this scan does not.
 *
 * @param sql - Function body or view query
 * @returns Identifiers in source order
 */
export function sqlIdentifiers(source: string): readonly SqlName[] {
  const sql = decodeUnicodeNames(source);
  const names: SqlName[] = [];
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const block = blockComment(sql, index + 2);
      index = block.index;
      if (block.open) break;
      continue;
    }
    const dollar = dollarAt(sql, index);
    if (dollar !== undefined) {
      const closed = takeDollar(sql, dollar);
      index = closed.index;
      if (closed.open) break;
      continue;
    }
    if (isEscapeString(sql, index)) {
      const quote = takeQuoted(sql, index + 2, true);
      index = quote.index;
      if (quote.open) break;
      continue;
    }
    const char = sql[index];
    if (char === "'") {
      const quote = takeQuoted(sql, index + 1, false);
      index = quote.index;
      if (quote.open) break;
      continue;
    }
    if (char === '"') {
      const quote = takeIdent(sql, index + 1);
      if (!quote.open) {
        names.push({ text: unescapeIdent(sql.slice(index + 1, quote.index - 1)), quoted: true });
      }
      index = quote.index;
      if (quote.open) break;
      continue;
    }
    if (isIdentStart(sql.charCodeAt(index))) {
      const word = readWord(sql, index);
      names.push({ text: word, quoted: false });
      index += word.length;
      continue;
    }
    index += 1;
  }
  return names;
}

/**
 * Renames a schema qualifier.
 *
 * Only an identifier is rewritten: `"from".name`, or `"from"` after the
 * keyword `schema`. A string, an escape string, a comment, and a dollar quote
 * that is not a routine or `DO` body keep their text. A routine or `DO` body
 * is code, so it is rewritten the same way.
 *
 * With `bare`, a plain `from` is rewritten too when it is the schema of a call,
 * `from.name(`. That is how Postgres reprints a function in another schema in a
 * policy. It is not for a routine body: the server stores a body as written, so
 * a body that named a schema bare has to keep naming it.
 *
 * @param sql - Step text
 * @param from - Schema name as stored, unquoted
 * @param to - Replacement schema name, unquoted
 * @param bare - Also rewrite a bare `from.name(` call
 * @returns `sql` with each matching qualifier renamed
 */
export function replaceSchemaName(sql: string, from: string, to: string, bare = false): string {
  const quoted = `"${to.replaceAll('"', '""')}"`;
  const out: string[] = [];
  let index = 0;
  let start = 0;
  // True after `SCHEMA` and through `IF NOT EXISTS`, so a name there is a schema.
  let named = false;
  while (index < sql.length) {
    const char = sql[index] ?? "";
    const dollar = dollarAt(sql, index);
    let end = index + 1;
    let keep = true;
    if (sql.startsWith("--", index)) {
      end = lineCommentEnd(sql, index + 2);
    } else if (sql.startsWith("/*", index)) {
      end = blockComment(sql, index + 2).index;
    } else if (dollar !== undefined) {
      const closed = takeDollar(sql, dollar);
      end = closed.index;
      if (!closed.open && isCodeBody(sql.slice(start, index))) {
        const tail = `$${dollar.tag}$`.length;
        out.push(
          sql.slice(index, dollar.end),
          replaceSchemaName(sql.slice(dollar.end, end - tail), from, to),
          sql.slice(end - tail, end),
        );
        keep = false;
      }
      named = false;
    } else if (isEscapeString(sql, index)) {
      end = takeQuoted(sql, index + 2, true).index;
      named = false;
    } else if (char === "'") {
      end = takeQuoted(sql, index + 1, false).index;
      named = false;
    } else if (char === '"') {
      const ident = takeIdent(sql, index + 1);
      end = ident.index;
      const next = skipTrivia(sql, end);
      const hit =
        !ident.open &&
        unescapeIdent(sql.slice(index + 1, end - 1)) === from &&
        (named || sql[next] === ".");
      if (hit) {
        out.push(quoted);
        keep = false;
      }
      named = false;
    } else if (isIdentStart(sql.charCodeAt(index))) {
      const word = readWord(sql, index);
      end = index + word.length;
      const lower = word.toLowerCase();
      if (bare && !named && lower === from && qualifiesCall(sql, index, end)) {
        out.push(quoted);
        keep = false;
      }
      named =
        lower === "schema" || (named && (lower === "if" || lower === "not" || lower === "exists"));
    } else if (char === ";") {
      start = end;
      named = false;
    } else if (!/\s/.test(char)) {
      named = false;
    }
    if (keep) out.push(sql.slice(index, end));
    index = end;
  }
  return out.join("");
}

/**
 * Whether the bare word at `start..end` is the schema of a function call: `oke.can_see(`.
 *
 * Postgres reprints a policy that calls a function in another schema as `oke.can_see(...)`, no
 * quotes, so the stored text and the step text that came from it name the schema that way.
 * Only a call is read as a schema. A table alias has no `(` after its column.
 */
function qualifiesCall(sql: string, start: number, end: number): boolean {
  let before = start - 1;
  while (before >= 0 && /\s/.test(sql[before] ?? "")) before -= 1;
  if (sql[before] === ".") return false;
  const dot = skipTrivia(sql, end);
  if (sql[dot] !== ".") return false;
  const name = skipTrivia(sql, dot + 1);
  let after: number;
  if (sql[name] === '"') {
    const ident = takeIdent(sql, name + 1);
    if (ident.open) return false;
    after = ident.index;
  } else if (isIdentStart(sql.charCodeAt(name))) {
    after = name + readWord(sql, name).length;
  } else {
    return false;
  }
  return sql[skipTrivia(sql, after)] === "(";
}

function isCodeBody(head: string): boolean {
  const text = sqlStatements(head).join(" ").replace(/\s+/g, " ").trim();
  return isRoutineHead(text) || /^do\b/i.test(text);
}

function unescapeIdent(text: string): string {
  return text.replaceAll('""', '"');
}
