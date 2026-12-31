/**
 * Placeholder for a generated expression held until the catalog is sealed.
 *
 * The token is `#` plus U+E001 plus the decimal index. An author expression
 * does not contain that character, so a written `#0` is not a held slot.
 *
 * The marker is not U+E000, and must not go back to it. 0.12.4 wrote `#` plus
 * U+E000 plus the index into snapshots and trigger functions for a counter
 * condition. A token in a stored catalog is from another process, so it has to
 * read as plain text: different from every printed condition, so a plan
 * replaces it, and hashed as it was stored.
 */

const PREFIX = "#\uE001";

/**
 * The token stored in place of a held expression.
 *
 * @param index - Slot in the hold list
 * @returns The placeholder
 */
export function heldToken(index: number): string {
  return `${PREFIX}${index}`;
}

/**
 * The slot a held token names.
 *
 * @param text - Expression text
 * @returns The slot index, or `undefined` when the text is not a held token
 */
export function heldIndex(text: string): number | undefined {
  if (!text.startsWith(PREFIX)) return undefined;
  const rest = text.slice(PREFIX.length);
  if (rest.length === 0 || !/^\d+$/.test(rest)) return undefined;
  const index = Number(rest);
  return Number.isSafeInteger(index) ? index : undefined;
}
