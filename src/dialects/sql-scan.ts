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
