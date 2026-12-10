/**
 * Referential actions a foreign key stores.
 *
 * This file imports nothing. Column builders read the list from here, so
 * checking `onDelete` does not load the catalog envelope. The words stay
 * strings (`cascade`, `set null`): they already say what they mean.
 */

/**
 * What Postgres does when a referenced row changes.
 *
 * Stored on the foreign key so `onDelete` and `onUpdate` survive compile.
 */
const REFERENTIAL_ACTIONS = [
  "cascade",
  "no action",
  "restrict",
  "set default",
  "set null",
] as const;

/** One referential action. */
export type ReferentialAction = (typeof REFERENTIAL_ACTIONS)[number];

/**
 * Returns the action when `value` is one this catalog stores.
 *
 * @param value - Author or document text
 * @returns The action, or `undefined` when it is not in the list
 */
export function referentialAction(value: string): ReferentialAction | undefined {
  for (const action of REFERENTIAL_ACTIONS) {
    if (action === value) return action;
  }
  return undefined;
}
