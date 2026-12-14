/**
 * Quote-aware scans over SQL the server printed or the generator wrote.
 *
 * `pg_get_constraintdef` and the migration text carry string literals,
 * quoted identifiers, and dollar-quoted bodies. A `(`, `)`, or `,` inside
 * one of those is text, never structure. Every scan here skips quoted text
 * whole, so `tstzrange("a", "b", '[)')` is one element.
 */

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
 * @param text - One statement, comments removed, whitespace collapsed, letters folded
 * @returns One text per action; `"unreadable"` when the text starts with `alter table` and the head cannot be split, or has no action; `undefined` when the text is not an `ALTER TABLE`
 */
export function alterTableActions(
  text: string,
): readonly string[] | typeof UNREADABLE_ALTER_TABLE | undefined {
  const alter = wordEnd(text, 0, "alter");
  const table = alter < 0 ? -1 : wordEnd(text, spaceEnd(text, alter), "table");
  if (table < 0) return undefined;
  let cursor = spaceEnd(text, table);
  const exists = wordEnd(text, cursor, "if");
  const afterIf = exists < 0 ? -1 : wordEnd(text, spaceEnd(text, exists), "exists");
  if (afterIf >= 0) cursor = spaceEnd(text, afterIf);
  const only = wordEnd(text, cursor, "only");
  if (only >= 0) cursor = spaceEnd(text, only);
  const parens = only >= 0 && text[cursor] === "(";
  if (parens) cursor = spaceEnd(text, cursor + 1);
  for (;;) {
    const end = namePartEnd(text, cursor);
    if (end < 0) return UNREADABLE_ALTER_TABLE;
    cursor = spaceEnd(text, end);
    if (text[cursor] !== ".") break;
    cursor = spaceEnd(text, cursor + 1);
  }
  if (parens) {
    if (text[cursor] !== ")") return UNREADABLE_ALTER_TABLE;
    cursor = spaceEnd(text, cursor + 1);
  }
  if (text[cursor] === "*") cursor += 1;
  const actions = splitTop(text.slice(cursor));
  return actions.length === 0 ? UNREADABLE_ALTER_TABLE : actions;
}

/** Index after the whitespace that starts at `index`. */
function spaceEnd(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
  return cursor;
}

/** Index after `word` when it stands at `index` as a whole word, or `-1`. */
function wordEnd(text: string, index: number, word: string): number {
  const end = index + word.length;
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
    const escape = wordEnd(text, spaceEnd(text, end), "uescape");
    if (escape < 0) return end;
    const quote = spaceEnd(text, escape);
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
