/**
 * The mark on `sql` text.
 *
 * A bare object with a `text` field is not SQL. Only {@link sqlText} sets the mark, so a where
 * object `{ text: "hello" }` stays a predicate on the column `text`.
 */

import { refuseValue } from "../../contracts/option.js";
import { definition } from "./misuse.js";

const SQL = Symbol.for("okmodel.sql");
const PARTS = Symbol.for("okmodel.sql.parts");

/** The template of a `sql` tag call: its literal parts, and what was interpolated between them. */
export type SqlParts = {
  readonly strings: readonly string[];
  readonly values: readonly unknown[];
};

/** SQL text `sql` captured. The mark is what makes it SQL. */
export type SqlText = {
  readonly text: string;
  readonly [SQL]: true;
};

/**
 * Marks a string as SQL text.
 *
 * @param text - SQL already rendered
 * @param parts - The template `text` was rendered from, when the `sql` tag made it
 * @returns The marked text
 */
export function sqlText(text: string, parts?: SqlParts): SqlText {
  if (parts === undefined) return { text, [SQL]: true };
  // Not enumerable: it describes the text and is not part of its value.
  return Object.defineProperty({ text, [SQL]: true } as SqlText, PARTS, { value: parts });
}

/**
 * The template behind `sql` text.
 *
 * @param value - Text a `sql` tag may have made
 * @returns The parts, or `undefined` when the text was not made from a template
 */
export function sqlParts(value: SqlText): SqlParts | undefined {
  return (value as { readonly [PARTS]?: SqlParts })[PARTS];
}

/**
 * Reads SQL text and refuses a bare string.
 *
 * @param where - The call the message names
 * @param value - The value the caller passed
 * @param example - The `sql` form the fix shows
 * @returns The SQL text
 * @throws OkmError OKM1120 when the value is not `sql`
 */
export function sqlBody(where: string, value: unknown, example: string): string {
  if (isSqlText(value)) return value.text;
  refuseValue(where, "SQL text", value, example);
}

/**
 * Refuses SQL text with nothing in it. One check for every place that takes a fragment.
 *
 * @param text - The text of a `sql` fragment
 * @param what - What the fragment is, as the start of the message: `A sql default`
 * @returns `text`, unchanged
 * @throws OkmError OKM1060 when `text` is empty or only whitespace
 */
export function filled(text: string, what: string): string {
  if (!text.trim()) definition(`${what} is empty.`);
  return text;
}

/**
 * Reports whether `value` is SQL text from {@link sqlText}.
 *
 * @param value - Any value
 * @returns `true` when the mark is set and `text` is a string
 */
export function isSqlText(value: unknown): value is SqlText {
  if (typeof value !== "object" || value === null) return false;
  const marked = value as { readonly [SQL]?: unknown; readonly text?: unknown };
  return marked[SQL] === true && typeof marked.text === "string";
}
