/**
 * Quote-aware scans over SQL the server printed or the generator wrote.
 *
 * `pg_get_constraintdef` and the migration text carry string literals,
 * quoted identifiers, and dollar-quoted bodies. A `(`, `)`, or `,` inside
 * one of those is text, never structure. Every scan here skips quoted text
 * whole, so `tstzrange("a", "b", '[)')` is one element.
 */

/**
 * End of the quoted text that starts at `index`, or `index` when none does.
 *
 * Covers a single-quoted string and a double-quoted identifier, both with a
 * doubled quote as the escape, and a dollar-quoted body.
 *
 * @param text - SQL text
 * @param index - Position to test
 * @returns The index just after the quoted text, or `index`
 */
export function literalEnd(text: string, index: number): number {
  const char = text[index];
  if (char === "'" || char === '"') return quotedEnd(text, index, char);
  if (char !== "$") return index;
  const tag = dollarTag(text, index);
  if (tag === undefined) return index;
  const close = text.indexOf(tag, index + tag.length);
  return close === -1 ? text.length : close + tag.length;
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
 * action `drop column x`. An optional `*` may follow the name.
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
  for (;;) {
    const end = namePartEnd(text, cursor);
    if (end < 0) return UNREADABLE_ALTER_TABLE;
    cursor = spaceEnd(text, end);
    if (text[cursor] !== ".") break;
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
  let cursor = index + 1;
  while (cursor < text.length) {
    if (text[cursor] !== '"') cursor += 1;
    else if (text[cursor + 1] === '"') cursor += 2;
    else return cursor === index + 1 ? -1 : cursor + 1;
  }
  return -1;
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

export function quotedEnd(text: string, index: number, quote: string): number {
  let cursor = index + 1;
  while (cursor < text.length) {
    if (text[cursor] !== quote) {
      cursor += 1;
      continue;
    }
    if (text[cursor + 1] === quote) {
      cursor += 2;
      continue;
    }
    return cursor + 1;
  }
  return text.length;
}

export function dollarTag(text: string, index: number): string | undefined {
  let end = index + 1;
  while (end < text.length) {
    const char = text[end] ?? "";
    if (char === "$") return text.slice(index, end + 1);
    if (!/^[A-Za-z0-9_]$/.test(char)) return undefined;
    end += 1;
  }
  return undefined;
}
