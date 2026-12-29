import { escapeRegExp } from "./escape-regexp.js";

/**
 * Whether SQL text holds a name as a whole identifier, quoted or not.
 *
 * It is a word search, not a parse: a name inside a string counts.
 *
 * @param text - SQL text
 * @param name - The name, unquoted
 */
export function namesIdentifier(text: string, name: string): boolean {
  if (text.includes(`"${name.replaceAll('"', '""')}"`)) return true;
  return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`).test(text);
}
