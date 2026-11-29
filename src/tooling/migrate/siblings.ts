/**
 * Migration files that share a parent.
 *
 * `okm generate` numbers a file one above the highest number in the
 * directory. Two files with the same number were generated from the same
 * parent, usually on two branches that were then merged. The later one does
 * not contain what the earlier one changed, so applying both either fails on
 * a column that exists or silently drops it. Apply, generate, check, and
 * doctor refuse it with OKM1548 and name the file to delete.
 */

import { existsSync, readdirSync } from "node:fs";

import { OkmError } from "../../contracts/error.js";

/** Files that share one number. */
export type SiblingGroup = {
  /** The parent every member was generated from, or `undefined` for the first number. */
  readonly parent: string | undefined;
  /** Migration ids in name order. The first is the one that stays. */
  readonly ids: readonly string[];
};

/**
 * Finds migration files that share a number.
 *
 * @param directory - Migrations directory. Missing means there are none
 * @returns One group per shared number, in number order
 */
export function siblingGroups(directory: string): readonly SiblingGroup[] {
  if (!existsSync(directory)) return [];
  const ids = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .map((file) => file.slice(0, -".sql".length))
    .sort();
  const byNumber = new Map<number, string[]>();
  for (const id of ids) {
    const number = /^(\d+)_/.exec(id)?.[1];
    if (number === undefined) continue;
    byNumber.set(Number(number), [...(byNumber.get(Number(number)) ?? []), id]);
  }
  const groups: SiblingGroup[] = [];
  for (const [number, members] of [...byNumber].sort((left, right) => left[0] - right[0])) {
    if (members.length < 2) continue;
    const parent = ids.filter((id) => Number(/^(\d+)_/.exec(id)?.[1] ?? Infinity) < number).at(-1);
    groups.push({ parent, ids: members });
  }
  return groups;
}

/**
 * The sentence that names the group and the file to delete.
 *
 * @param group - Files that share a number
 * @returns One sentence, no trailing newline
 */
export function siblingSentence(group: SiblingGroup): string {
  const [first, ...later] = group.ids;
  const parent = group.parent === undefined ? "an empty schema" : group.parent;
  return `${group.ids.join(" and ")} were generated from the same parent, ${parent}. ${later.join(" and ")} does not contain what ${first ?? ""} changed.`;
}

/**
 * The fix text for a group.
 *
 * @param group - Files that share a number
 * @returns The files to delete, and the command that writes the next one
 */
export function siblingFix(group: SiblingGroup): string {
  const [first, ...later] = group.ids;
  const files = later.map((id) => `${id}.sql and ${id}.catalog.json`).join(", ");
  return `Delete ${files}, then run okm generate again. It writes what the schema still needs on top of ${first ?? "the first file"}.`;
}

/**
 * Refuses a directory that has migration files with a shared number.
 *
 * @param directory - Migrations directory
 * @param pending - When set, only a group with a member in this set is refused
 * @throws OkmError OKM1548 naming the group and the file to delete
 */
export function assertNoSiblings(directory: string, pending?: ReadonlySet<string>): void {
  for (const group of siblingGroups(directory)) {
    if (pending !== undefined && !group.ids.some((id) => pending.has(id))) continue;
    throw new OkmError("OKM1548", siblingSentence(group), {
      fix: { summary: siblingFix(group) },
    });
  }
}
