/**
 * Shared operand for `matches` and `relevance`.
 *
 * Both helpers store this shape. The SQL compiler reads it once, so `search`
 * and the two helpers emit the same text.
 */

import { closedKeys, refuseValue } from "../../../contracts/option.js";
import type { MatchValue, SearchMatch, TextSearchLanguage } from "../operators.js";

/** The ways a search text is read. */
export const MATCHES: readonly SearchMatch[] = [
  "natural",
  "any-word",
  "all-words",
  "phrase",
  "advanced",
];

/** Options `matches` and `relevance` take. */
export type SearchOptions = {
  /** How to match. Omitted means `natural`. */
  readonly match?: SearchMatch;
  /**
   * Text search language, such as `english`, or a `searchLanguage()` value.
   * Omitted uses the database default.
   */
  readonly language?: string | TextSearchLanguage;
};

/**
 * Refuses an option `matches` or `relevance` does not take, and a value it does not read.
 *
 * @param where - The call, such as `matches()`
 * @param options - What the caller passed
 * @param accepted - The keys the call takes
 */
export function checkSearchOptions(
  where: string,
  options: unknown,
  accepted: readonly string[],
): void {
  closedKeys(where, options, accepted);
  const { match, language } = (options ?? {}) as Record<string, unknown>;
  if (match !== undefined && !MATCHES.includes(match as SearchMatch)) {
    refuseValue(
      where,
      "the option `match`",
      match,
      'Pass match: "natural", "any-word", "all-words", "phrase", or "advanced", or leave match out.',
    );
  }
  if (language !== undefined && typeof language !== "string" && !isSearchLanguage(language)) {
    refuseValue(
      where,
      "the option `language`",
      language,
      'Pass language: "english", the name of a text search configuration, or leave language out.',
    );
  }
}

/** Whether a value is what `searchLanguage()` returns. */
export function isSearchLanguage(value: unknown): value is TextSearchLanguage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly kind?: unknown }).kind === "searchLanguage" &&
    typeof (value as { readonly name?: unknown }).name === "string"
  );
}

/**
 * Stores the text, the match, and the language.
 *
 * @param query - Text to look for
 * @param options - Match and language. Omitted means natural, database language
 * @returns The operand both helpers tag
 */
export function searchValue(query: string, options?: SearchOptions): MatchValue {
  return {
    query,
    match: options?.match ?? "natural",
    language: options?.language,
  };
}
