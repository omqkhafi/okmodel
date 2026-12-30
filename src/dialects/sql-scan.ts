/**
 * Quote-aware scans over SQL the server printed or the generator wrote.
 *
 * `pg_get_constraintdef` and the migration text carry string literals,
 * quoted identifiers, and dollar-quoted bodies. A `(`, `)`, or `,` inside
 * one of those is text, never structure. Every scan here skips quoted text
 * whole, so `tstzrange("a", "b", '[)')` is one element.
 */

import { OkmError } from "../contracts/error.js";

/** Where a scanned span ends, and whether its closing quote or comment was never found. */
export type Span = { readonly index: number; readonly open: boolean };

/** A dollar-quote opener: its tag (`""` for `$$`) and the index after it. */
export type Dollar = { readonly tag: string; readonly end: number };

/**
 * The quoted text that starts at `index`, or `undefined` when none does.
 *
 * Covers the rules PostgreSQL's lexer has for text that hides structure: a
 * `'...'` string (`''` is a quote), an `E'...'` string (a backslash makes the
 * next character part of the string), a `"..."` identifier (`""` is a quote),
 * and a `$tag$...$tag$` body. `U&'...'` and `U&"..."` end like their plain
 * forms. An `E` that follows an identifier character is part of a word.
 *
 * @param text - SQL text
 * @param index - Position to test
 * @returns The end of the text, and whether it has no closing quote
 */
export function literalAt(text: string, index: number): Span | undefined {
  if (isEscapeString(text, index)) return takeQuoted(text, index + 2, true);
  const char = text[index];
  if (char === "'") return takeQuoted(text, index + 1, false);
  if (char === '"') return takeIdent(text, index + 1);
  const dollar = dollarAt(text, index);
  return dollar === undefined ? undefined : takeDollar(text, dollar);
}

/**
 * End of the quoted text that starts at `index`, or `index` when none does.
 *
 * @param text - SQL text
 * @param index - Position to test
 * @returns The index just after the quoted text, or `index`
 */
export function literalEnd(text: string, index: number): number {
  return literalAt(text, index)?.index ?? index;
}

/**
 * Removes `--` and nested block comments that are outside quoted text.
 *
 * Each comment becomes one space, so a comment between two words keeps them apart. A
 * comment marker inside a string, an identifier, or a dollar quote is text.
 * The rules are the ones {@link literalAt} reads, so a text this function
 * already cleaned comes back unchanged.
 *
 * @param sql - SQL text
 * @returns The text, and whether a quote, a block comment, or a dollar quote was never closed
 */
export function stripComments(sql: string): { readonly text: string; readonly open: boolean } {
  let out = "";
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      out += " ";
      index = lineCommentEnd(sql, index + 2);
      continue;
    }
    const block = sql.startsWith("/*", index) ? blockComment(sql, index + 2) : undefined;
    const span = block ?? literalAt(sql, index);
    if (span === undefined) {
      out += sql[index] ?? "";
      index += 1;
      continue;
    }
    out += block === undefined ? sql.slice(index, span.index) : " ";
    index = span.index;
    if (span.open) return { text: out, open: true };
  }
  return { text: out, open: false };
}

/**
 * Index of the `)` that closes the `(` at `open`, or the text length.
 *
 * @param text - SQL text
 * @param open - Index of the opening parenthesis
 */
export function closingParen(text: string, open: number): number {
  let depth = 0;
  let index = open;
  while (index < text.length) {
    const skip = literalEnd(text, index);
    if (skip > index) {
      index = skip;
      continue;
    }
    const char = text[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return text.length;
}

/**
 * Splits at each comma outside parentheses and outside quoted text.
 *
 * @param text - SQL text
 * @returns Trimmed, non-empty parts
 */
export function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const skip = literalEnd(text, index);
    if (skip > index) {
      index = skip;
      continue;
    }
    const char = text[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
    index += 1;
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** What {@link alterTableActions} returns for an `ALTER TABLE` whose head it cannot split. */
export const UNREADABLE_ALTER_TABLE = "unreadable";

/**
 * The actions of an `ALTER TABLE`, split at the commas outside parentheses
 * and quoted text.
 *
 * After `alter table [if exists] [only]` the table name is read as parts
 * separated by `.` with optional whitespace on both sides. A part is a
 * `"quoted"` identifier (a doubled quote is one quote), a `U&"..."`
 * identifier with an optional `uescape '<char>'`, or a bare word. A part ends
 * where its closing quote or its word ends, so `"t"drop column x` has the
 * action `drop column x`. After `only` the name may stand in parentheses. An
 * optional `*` may follow the name.
 *
 * @param text - One statement, comments removed, whitespace collapsed, unquoted words folded. Dollar tags, strings, and quoted identifiers keep their case
 * @returns One text per action; `"unreadable"` when the text starts with `alter table` and the head cannot be split, or has no action; `undefined` when the text is not an `ALTER TABLE`
 */
export function alterTableActions(
  text: string,
): readonly string[] | typeof UNREADABLE_ALTER_TABLE | undefined {
  const head = readAlterTableHead(text);
  if (head === undefined) return undefined;
  if (head === UNREADABLE_ALTER_TABLE) return UNREADABLE_ALTER_TABLE;
  const actions = splitTop(text.slice(head.end));
  return actions.length === 0 ? UNREADABLE_ALTER_TABLE : actions;
}

/** A name read from SQL, and the index where the next token starts. */
export type SqlName = { readonly text: string; readonly end: number };

/**
 * The head of an `ALTER TABLE`: the table name and the index where the actions start.
 *
 * `IF EXISTS`, `ONLY`, parentheses around the name, a trailing `*`, quoted
 * parts, and spaces or comments around a `.` are the same rules
 * {@link alterTableActions} uses. The name text is the slice from the first
 * part through the last, so spaces around a dot stay in it.
 *
 * @param text - One statement, unquoted words folded the way the caller already folded them
 * @returns The name, `"unreadable"` when the text is an `ALTER TABLE` whose name cannot be read, or `undefined` when it is not an `ALTER TABLE`
 */
export function readAlterTableHead(
  text: string,
): SqlName | typeof UNREADABLE_ALTER_TABLE | undefined {
  const alter = wordEnd(text, 0, "alter");
  const table = alter < 0 ? -1 : wordEnd(text, triviaEnd(text, alter), "table");
  if (table < 0) return undefined;
  let cursor = triviaEnd(text, table);
  const exists = wordEnd(text, cursor, "if");
  const afterIf = exists < 0 ? -1 : wordEnd(text, triviaEnd(text, exists), "exists");
  if (afterIf >= 0) cursor = triviaEnd(text, afterIf);
  const name = relationAt(text, cursor);
  return name ?? UNREADABLE_ALTER_TABLE;
}

/**
 * A relation name at `index`: optional `ONLY`, optional parentheses, a
 * qualified name, and an optional trailing `*`.
 *
 * @param text - SQL text
 * @param index - Position to start at
 * @returns The name, or `undefined` when none starts here or a quote or parenthesis is not closed
 */
export function relationAt(text: string, index: number): SqlName | undefined {
  let cursor = triviaEnd(text, index);
  const only = wordEnd(text, cursor, "only");
  let parens = false;
  if (only >= 0) {
    cursor = triviaEnd(text, only);
    parens = text[cursor] === "(";
    if (parens) cursor = triviaEnd(text, cursor + 1);
  }
  const name = qualifiedNameAt(text, cursor);
  if (name === undefined) return undefined;
  cursor = name.end;
  if (parens) {
    if (text[cursor] !== ")") return undefined;
    cursor = triviaEnd(text, cursor + 1);
  }
  if (text[cursor] === "*") cursor += 1;
  return { text: name.text, end: cursor };
}

/**
 * A qualified name at `index`: parts separated by `.`, with spaces and comments
 * between them. A part is a quoted identifier, a `U&"..."` identifier, or a bare word.
 *
 * @param text - SQL text
 * @param index - Position to start at
 * @returns The name slice and the index of the next token, or `undefined` when none starts here
 */
export function qualifiedNameAt(text: string, index: number): SqlName | undefined {
  let cursor = triviaEnd(text, index);
  const start = cursor;
  const first = namePartEnd(text, cursor);
  if (first < 0) return undefined;
  let end = first;
  cursor = triviaEnd(text, first);
  while (text[cursor] === ".") {
    const part = triviaEnd(text, cursor + 1);
    const next = namePartEnd(text, part);
    if (next < 0) return undefined;
    end = next;
    cursor = triviaEnd(text, next);
  }
  return { text: text.slice(start, end), end: cursor };
}

/**
 * Whether `word` stands outside a string, an identifier, a comment, and a dollar quote.
 *
 * A match is a whole word. `deleted` is not `delete`. The text is compared as written,
 * so a caller that folded case passes a folded word.
 *
 * @param text - SQL text
 * @param word - The word, in the case `text` uses
 * @returns `true` when the word is there
 */
export function hasWord(text: string, word: string): boolean {
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("--", index)) {
      index = lineCommentEnd(text, index + 2);
      continue;
    }
    if (text.startsWith("/*", index)) {
      index = blockComment(text, index + 2).index;
      continue;
    }
    const skip = literalEnd(text, index);
    if (skip > index) {
      index = skip;
      continue;
    }
    if (wordEnd(text, index, word) >= 0) return true;
    index += 1;
  }
  return false;
}

/**
 * The first word of a statement, in lower case, after leading spaces and comments.
 *
 * @param text - SQL text
 * @returns The word, or `""` when the text does not start with one
 */
export function firstWord(text: string): string {
  const start = triviaEnd(text, 0);
  let end = start;
  while (isWordChar(text.charCodeAt(end))) end += 1;
  return text.slice(start, end).toLowerCase();
}

/**
 * One token of a statement, as PostgreSQL's lexer cuts it.
 *
 * A `word` is folded to lower case. An `ident` is the name between the quotes, with `""` read as
 * one quote. A `unicode` is a `U&"..."` name, not decoded. A `symbol` is one character.
 */
export type SqlToken = {
  readonly kind: "word" | "ident" | "unicode" | "string" | "number" | "symbol";
  /** Empty for a `string`, a `number`, and a `unicode`. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
};

/**
 * Cuts a statement somebody else wrote into tokens, without its spaces and comments.
 *
 * It is stricter than the scans above, because its caller decides from the tokens what a text may
 * do. A `--` comment ends at a carriage return too, and an `E'...'` string keeps its backslashes
 * after a line break and a second quote, as in PostgreSQL. A `$` that opens no dollar quote is a
 * symbol of its own, so a parameter is one.
 *
 * @param text - SQL text, read with `standard_conforming_strings` on
 * @returns The tokens, or `undefined` when a quote or a comment is never closed
 */
export function sqlTokens(text: string): readonly SqlToken[] | undefined {
  const tokens: SqlToken[] = [];
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("--", index)) {
      index = strictLineEnd(text, index);
      continue;
    }
    if (text.startsWith("/*", index)) {
      const block = blockComment(text, index + 2);
      if (block.open) return undefined;
      index = block.index;
      continue;
    }
    const code = text.charCodeAt(index);
    if (isSqlSpace(code)) {
      index += 1;
      continue;
    }
    const start = index;
    const unicode = /^[uU]&"/.test(text.slice(index, index + 3));
    const escape = isEscapeString(text, index);
    const span = unicode ? takeIdent(text, index + 3) : literalAt(text, index);
    if (span !== undefined) {
      if (span.open) return undefined;
      index = span.index;
      if (escape) {
        const joined = continued(text, index);
        if (joined === undefined) return undefined;
        index = joined;
      }
      const quoted = code === 34;
      tokens.push({
        kind: unicode ? "unicode" : quoted ? "ident" : "string",
        text: quoted ? text.slice(start + 1, index - 1).replaceAll('""', '"') : "",
        start,
        end: index,
      });
      continue;
    }
    index += 1;
    const digit = code >= 48 && code <= 57;
    if (digit) while (isIdentCont(text.charCodeAt(index))) index += 1;
    const word = !digit && code !== 36 && isWordChar(code);
    if (word) while (isWordChar(text.charCodeAt(index))) index += 1;
    tokens.push({
      kind: digit ? "number" : word ? "word" : "symbol",
      text: digit ? "" : text.slice(start, index).toLowerCase(),
      start,
      end: index,
    });
  }
  return tokens;
}

/** End of an `E'...'` string that goes on after a line break, or `undefined` when it is not closed. */
function continued(text: string, index: number): number | undefined {
  let end = index;
  for (;;) {
    let cursor = end;
    let broken = false;
    for (;;) {
      const code = text.charCodeAt(cursor);
      if (isSqlSpace(code)) {
        broken ||= code === 10 || code === 13;
        cursor += 1;
      } else if (text.startsWith("--", cursor)) cursor = strictLineEnd(text, cursor);
      else break;
    }
    if (!broken || text[cursor] !== "'") return end;
    const next = takeQuoted(text, cursor + 1, true);
    if (next.open) return undefined;
    end = next.index;
  }
}

/** Index of the line feed or carriage return that ends the `--` comment at `index`. */
function strictLineEnd(text: string, index: number): number {
  let end = index;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end += 1;
  return end;
}

/** Space, tab, line feed, vertical tab, form feed, or carriage return. A no-break space is a name character. */
function isSqlSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

/** Index after whitespace and comments. A comment becomes nothing the caller has to read. */
function triviaEnd(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length) {
    if (/\s/.test(text[cursor] ?? "")) {
      cursor += 1;
      continue;
    }
    if (text.startsWith("--", cursor)) {
      cursor = lineCommentEnd(text, cursor + 2);
      continue;
    }
    if (text.startsWith("/*", cursor)) {
      const block = blockComment(text, cursor + 2);
      cursor = block.index;
      if (block.open) return cursor;
      continue;
    }
    return cursor;
  }
  return cursor;
}

/** Index after `word` when it stands at `index` as a whole word, or `-1`. */
function wordEnd(text: string, index: number, word: string): number {
  const end = index + word.length;
  if (index > 0 && NAME_CHAR.test(text[index - 1] ?? "")) return -1;
  if (text.slice(index, end) !== word || NAME_CHAR.test(text[end] ?? "")) return -1;
  return end;
}

/** Characters that continue a word. */
const NAME_CHAR = /[\p{L}\p{N}_$]/u;

/** Characters that end a bare name part. */
const NAME_STOP = /[\s".*,;()]/;

/**
 * End of the table-name part at `index`, or `-1` when none starts there or
 * its quote is not closed.
 */
function namePartEnd(text: string, index: number): number {
  if (text.startsWith('u&"', index)) {
    const end = identEnd(text, index + 2);
    if (end < 0) return end;
    const escape = wordEnd(text, triviaEnd(text, end), "uescape");
    if (escape < 0) return end;
    const quote = triviaEnd(text, escape);
    return text[quote] === "'" && text[quote + 2] === "'" ? quote + 3 : -1;
  }
  if (text[index] === '"') return identEnd(text, index);
  let end = index;
  while (end < text.length && !NAME_STOP.test(text[end] ?? "")) end += 1;
  return end === index ? -1 : end;
}

/** End of the non-empty quoted identifier that starts at `index`, or `-1` when it is empty or not closed. */
function identEnd(text: string, index: number): number {
  const ident = takeIdent(text, index + 1);
  return ident.open || ident.index === index + 2 ? -1 : ident.index;
}

/**
 * The text inside the leading parenthesis group, or the trimmed text.
 *
 * @param text - SQL text
 */
export function unwrapGroup(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("(")) return trimmed;
  const close = closingParen(trimmed, 0);
  return close === trimmed.length ? trimmed : trimmed.slice(1, close);
}

/**
 * Folds unquoted words to lower case.
 *
 * The scan reads `sql` as written. A word is folded only when it stands
 * outside a string, an escape string, a quoted identifier, a dollar quote,
 * and a comment. A dollar tag, a string body, an `E''` body, and a quoted
 * identifier keep their spelling. With `mask`, those bodies become spaces,
 * so a word written inside one cannot match a keyword. The delimiters stay.
 *
 * @param sql - SQL text
 * @param options - `mask` hides literal and quoted-identifier bodies
 * @returns The folded text
 */
export function foldSqlWords(sql: string, options?: { readonly mask?: boolean }): string {
  const mask = options?.mask === true;
  let out = "";
  let index = 0;
  while (index < sql.length) {
    if (sql.startsWith("--", index)) {
      const end = lineCommentEnd(sql, index + 2);
      out += sql.slice(index, end);
      index = end;
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const block = blockComment(sql, index + 2);
      out += sql.slice(index, block.index);
      index = block.index;
      continue;
    }
    const span = literalAt(sql, index);
    if (span !== undefined) {
      out += mask ? maskedLiteral(sql, index, span) : sql.slice(index, span.index);
      index = span.index;
      continue;
    }
    if (isWordChar(sql.charCodeAt(index))) {
      let end = index + 1;
      while (end < sql.length && isWordChar(sql.charCodeAt(end))) end += 1;
      out += sql.slice(index, end).toLowerCase();
      index = end;
      continue;
    }
    out += sql[index] ?? "";
    index += 1;
  }
  return out;
}

/**
 * A literal with its body replaced by spaces.
 *
 * The opener and the closer stay, including the dollar tag, so the span still
 * has the same shape. An unclosed literal has no closer.
 */
function maskedLiteral(sql: string, index: number, span: Span): string {
  const end = span.index;
  if (isEscapeString(sql, index)) {
    return maskedBody(sql.slice(index, index + 2), end - (index + 2), span.open ? "" : "'");
  }
  const char = sql[index];
  if (char === "'" || char === '"') {
    return maskedBody(char, end - (index + 1), span.open ? "" : char);
  }
  const dollar = dollarAt(sql, index);
  if (dollar === undefined) return sql.slice(index, end);
  const tag = `$${dollar.tag}$`;
  return maskedBody(tag, end - dollar.end, span.open ? "" : tag);
}

/** `opener`, `length` spaces, and `closer`. The closer is counted out of `length`. */
function maskedBody(opener: string, span: number, closer: string): string {
  return `${opener}${" ".repeat(Math.max(0, span - closer.length))}${closer}`;
}

/** ASCII letter or `_`: where an unquoted word starts. */
export function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** ASCII letter, digit, or `_`. */
export function isIdentCont(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

/** A character that continues an unquoted word in PostgreSQL: a letter, a digit, `_`, `$`, or a byte above 127. */
function isWordChar(code: number): boolean {
  return isIdentCont(code) || code === 36 || code >= 128;
}

/** End of the `--` comment whose text starts at `index`: the newline, or the end. */
export function lineCommentEnd(sql: string, index: number): number {
  while (index < sql.length && sql.charCodeAt(index) !== 10) index += 1;
  return index;
}

/** End of the nested block comment whose text starts at `index`. */
export function blockComment(sql: string, index: number): Span {
  let depth = 1;
  while (index < sql.length) {
    if (sql.startsWith("/*", index)) {
      depth += 1;
      index += 2;
      continue;
    }
    if (sql.startsWith("*/", index)) {
      depth -= 1;
      index += 2;
      if (depth === 0) return { index, open: false };
      continue;
    }
    index += 1;
  }
  return { index, open: true };
}

/**
 * The dollar-quote opener at `index`: `$$` or `$tag$`.
 *
 * A tag starts with a letter, `_`, or a byte above 127, never a digit, so
 * `$1` is a parameter. A `$` that follows a word character is part of that
 * word: `x$a$` is one identifier.
 */
export function dollarAt(sql: string, index: number): Dollar | undefined {
  if (sql.charCodeAt(index) !== 36) return undefined;
  if (index > 0 && isWordChar(sql.charCodeAt(index - 1))) return undefined;
  const next = index + 1;
  if (sql.charCodeAt(next) === 36) return { tag: "", end: next + 1 };
  if (!isIdentStart(sql.charCodeAt(next)) && !(sql.charCodeAt(next) >= 128)) return undefined;
  let cursor = next + 1;
  while (isIdentCont(sql.charCodeAt(cursor)) || sql.charCodeAt(cursor) >= 128) cursor += 1;
  if (sql.charCodeAt(cursor) !== 36) return undefined;
  return { tag: sql.slice(next, cursor), end: cursor + 1 };
}

/** The dollar quote that `dollar` opens, through the same tag. */
export function takeDollar(sql: string, dollar: Dollar): Span {
  const closer = `$${dollar.tag}$`;
  const found = sql.indexOf(closer, dollar.end);
  if (found === -1) return { index: sql.length, open: true };
  return { index: found + closer.length, open: false };
}

/** The `'...'` text whose first character is at `index`. With `escape`, a backslash makes the next character part of it. */
export function takeQuoted(sql: string, index: number, escape: boolean): Span {
  while (index < sql.length) {
    const char = sql[index];
    if (escape && char === "\\") {
      if (index + 1 >= sql.length) return { index: sql.length, open: true };
      index += 2;
      continue;
    }
    if (char === "'") {
      if (sql[index + 1] === "'") {
        index += 2;
        continue;
      }
      return { index: index + 1, open: false };
    }
    index += 1;
  }
  return { index, open: true };
}

/** The `"..."` identifier whose first character is at `index`. */
export function takeIdent(sql: string, index: number): Span {
  while (index < sql.length) {
    if (sql[index] === '"') {
      if (sql[index + 1] === '"') {
        index += 2;
        continue;
      }
      return { index: index + 1, open: false };
    }
    index += 1;
  }
  return { index, open: true };
}

/** Whether an `E'` or `e'` string starts at `index`, and not the tail of a word. */
export function isEscapeString(sql: string, index: number): boolean {
  const code = sql.charCodeAt(index);
  if (code !== 69 && code !== 101) return false;
  if (sql.charCodeAt(index + 1) !== 39) return false;
  return !(index > 0 && isWordChar(sql.charCodeAt(index - 1)));
}

/**
 * Writes each `U&"..."` name as the plain `"..."` name PostgreSQL reads it as, without its
 * `uescape`.
 *
 * A guard that compares a name reads the text through this, so an escape does not hide one.
 * A `U&"..."` inside a comment, a string, or a dollar quote is left as text. A caller that
 * reads such a body as code calls this on the body too.
 *
 * @param sql - SQL text
 * @returns The same statements, with every Unicode name decoded
 * @throws OkmError when an escape cannot be read, so no guard passes a name it has not seen
 */
export function decodeUnicodeNames(sql: string): string {
  if (!/u&"/i.test(sql)) return sql;
  let out = "";
  let index = 0;
  while (index < sql.length) {
    const unicode =
      sql.slice(index, index + 3).toLowerCase() === 'u&"' &&
      !(index > 0 && NAME_CHAR.test(sql[index - 1] ?? ""));
    if (unicode) {
      const name = takeIdent(sql, index + 3);
      if (!name.open) {
        const clause = unicodeEscape(sql, name.index);
        const text = sql.slice(index + 3, name.index - 1).replaceAll('""', '"');
        const decoded = clause && decodeEscapes(text, clause.escape);
        if (clause === undefined || decoded === undefined) {
          throw new OkmError(
            "invalid",
            `okm cannot read the escapes of the name ${sql.slice(index, name.index)}.`,
            { fix: { summary: 'Write the name plainly, as "name".' } },
          );
        }
        out += `"${decoded.replaceAll('"', '""')}"`;
        index = clause.end;
        continue;
      }
    }
    let end = index + 1;
    if (sql.startsWith("--", index)) end = lineCommentEnd(sql, index + 2);
    else if (sql.startsWith("/*", index)) end = blockComment(sql, index + 2).index;
    else end = literalAt(sql, index)?.index ?? end;
    out += sql.slice(index, end);
    index = end;
  }
  return out;
}

/** The escape character of the name that ends at `index`, and where its `uescape` ends. */
function unicodeEscape(
  sql: string,
  index: number,
): { readonly escape: string; readonly end: number } | undefined {
  const word = triviaEnd(sql, index);
  const after = word + "uescape".length;
  if (sql.slice(word, after).toLowerCase() !== "uescape" || NAME_CHAR.test(sql[after] ?? "")) {
    return { escape: "\\", end: index };
  }
  const quote = triviaEnd(sql, after);
  const escape = sql[quote + 1] ?? "";
  // PostgreSQL takes one character that is no hex digit, `+`, quote, or space.
  if (sql[quote] !== "'" || sql[quote + 2] !== "'" || /^[0-9a-f+'"\s]?$/i.test(escape)) {
    return undefined;
  }
  return { escape, end: quote + 3 };
}

/** `text` with `\XXXX`, `\+XXXXXX`, and `\\` read, or `undefined` when an escape is none of them. */
function decodeEscapes(text: string, escape: string): string | undefined {
  const units: number[] = [];
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== escape) {
      out += text[index] ?? "";
      continue;
    }
    if (text[index + 1] === escape) {
      out += escape;
      index += 1;
      continue;
    }
    const long = text[index + 1] === "+";
    const start = index + (long ? 2 : 1);
    const length = long ? 6 : 4;
    const hex = text.slice(start, start + length);
    const code = Number.parseInt(hex, 16);
    if (hex.length !== length || /[^0-9a-f]/i.test(hex) || code === 0 || code > 0x10ffff) {
      return undefined;
    }
    out += String.fromCodePoint(code);
    units.push(code);
    index = start + length - 1;
  }
  // A surrogate is half of a character, and only a pair makes one.
  if (units.some((code) => code >= 0xd800 && code <= 0xdfff) && /\p{Surrogate}/u.test(out)) {
    return undefined;
  }
  return out;
}
