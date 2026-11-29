/**
 * The one place a count meets its noun.
 *
 * Every report that prints `2 attempts` or `indexes: 2` goes through here, so
 * an irregular plural is spelled once.
 */

/** Nouns whose plural is not the word and an `s`. */
const IRREGULAR: Readonly<Record<string, string>> = {
  index: "indexes",
  policy: "policies",
  "default privilege": "default privileges",
};

/**
 * The plural of one noun.
 *
 * @param noun - Singular noun, such as `index` or `event trigger`
 * @returns The plural, such as `indexes`
 */
export function plural(noun: string): string {
  const irregular = IRREGULAR[noun];
  if (irregular !== undefined) return irregular;
  if (noun.endsWith("s")) return noun;
  return `${noun}s`;
}

/**
 * `1 attempt`, `2 attempts`, `1 index`, `2 indexes`.
 *
 * @param count - How many
 * @param noun - Singular noun
 * @returns The count and its noun
 */
export function counted(count: number, noun: string): string {
  return `${String(count)} ${count === 1 ? noun : plural(noun)}`;
}
