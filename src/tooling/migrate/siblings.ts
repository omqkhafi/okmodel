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
type SiblingGroup = {
  /** The parent every member was generated from, or `undefined` for the first number. */
  readonly parent: string | undefined;
  /** Migration ids in name order. */
  readonly ids: readonly string[];
};

/**
 * What the targets' histories say about which sibling ran.
 *
 * `ran` holds the ledger ids of every target that answered. A
 * `provisioned@<id>` or `baselined@<id>` mark counts as the id it names. A
 * target whose history table does not exist answered: nothing ran there. A
 * target that could not be read (it did not connect, or timed out) is in
 * `unread`, not in `ran`, and its history may hold either file.
 */
export type SiblingRuns = {
  readonly ran: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unread: readonly string[];
  /**
   * No history was read at all, because the command has no usable target to read it from.
   * Which file ran is not confirmed, and there is no target name to list under `unread`.
   */
  readonly nothingRead?: true;
};

/** What a command knows when it has no usable target: nothing about which file ran. */
export const NOTHING_READ: SiblingRuns = { ran: new Map(), unread: [], nothingRead: true };

/** Whether some target that could have run a file was not read. */
function unconfirmed(runs: SiblingRuns | undefined): boolean {
  return runs !== undefined && (runs.unread.length > 0 || runs.nothingRead === true);
}

/**
 * Groups migration ids that share a number.
 *
 * @param all - Migration ids, in any order
 * @returns One group per shared number, in number order
 */
export function siblingGroupsOf(all: readonly string[]): readonly SiblingGroup[] {
  const ids = [...all].sort();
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
 * Finds migration files that share a number.
 *
 * @param directory - Migrations directory. Missing means there are none
 * @returns One group per shared number, in number order
 */
export function siblingGroups(directory: string): readonly SiblingGroup[] {
  if (!existsSync(directory)) return [];
  return siblingGroupsOf(
    readdirSync(directory)
      .filter((file) => file.endsWith(".sql"))
      .map((file) => file.slice(0, -".sql".length)),
  );
}

/** What the targets' history says about one group. */
type Keeper =
  | { readonly kind: "name" }
  | {
      readonly kind: "ran";
      readonly id: string;
      readonly targets: readonly string[];
    }
  | {
      readonly kind: "split";
      readonly ran: readonly (readonly [string, readonly string[]])[];
    };

function keeperOf(group: SiblingGroup, runs: SiblingRuns | undefined): Keeper {
  if (runs === undefined) return { kind: "name" };
  const ran: [string, string[]][] = [];
  for (const id of group.ids) {
    const targets = [...runs.ran].filter(([, ids]) => ids.has(id)).map(([target]) => target);
    if (targets.length > 0) ran.push([id, targets]);
  }
  if (ran.length === 0) return { kind: "name" };
  const only = ran[0];
  if (ran.length === 1 && only !== undefined) {
    return { kind: "ran", id: only[0], targets: only[1] };
  }
  return { kind: "split", ran };
}

/** The targets that were not read, and what that means for the keeper. */
function unreadSentence(runs: SiblingRuns | undefined, keeper: Keeper): string {
  if (runs?.nothingRead === true) {
    return " No target history was read. Which file to keep is not confirmed: only name order is left, and either file may have run on a target.";
  }
  const unread = runs?.unread ?? [];
  if (unread.length === 0) return "";
  const list = unread.join(", ");
  return keeper.kind === "name"
    ? ` Not read: ${list}. Which file to keep is not confirmed: only name order is left, and either file may have run there.`
    : ` Not read: ${list}. The file on those targets is not confirmed.`;
}

function onTargets(targets: readonly string[]): string {
  return targets.length === 1 ? `target ${targets[0] ?? ""}` : `targets ${targets.join(", ")}`;
}

/**
 * The sentence that names the group and the file to delete.
 *
 * @param group - Files that share a number
 * @param runs - Ledger ids per readable target, when the caller read them
 * @returns One sentence, no trailing newline
 */
export function siblingSentence(group: SiblingGroup, runs?: SiblingRuns): string {
  const parent = group.parent === undefined ? "an empty schema" : group.parent;
  const keeper = keeperOf(group, runs);
  const same = `${group.ids.join(" and ")} were generated from the same parent, ${parent}.`;
  if (keeper.kind === "ran") {
    const others = group.ids.filter((id) => id !== keeper.id);
    return `${same} ${keeper.id} already ran on ${onTargets(keeper.targets)}. ${others.join(" and ")} does not contain what ${keeper.id} changed.${unreadSentence(runs, keeper)}`;
  }
  if (keeper.kind === "split") {
    const where = keeper.ran
      .map(([id, targets]) => `${id} ran on ${onTargets(targets)}`)
      .join("; ");
    return `${same} Both ran, on different targets: ${where}.${unreadSentence(runs, keeper)}`;
  }
  const [first, ...later] = group.ids;
  if (unconfirmed(runs)) return `${same}${unreadSentence(runs, keeper)}`;
  return `${same} ${later.join(" and ")} does not contain what ${first ?? ""} changed.`;
}

/**
 * The fix text for a group.
 *
 * @param group - Files that share a number
 * @param runs - Ledger ids per readable target, when the caller read them
 * @returns The files to delete, and the command that writes the next one
 */
export function siblingFix(group: SiblingGroup, runs?: SiblingRuns): string {
  const keeper = keeperOf(group, runs);
  if (keeper.kind === "split") {
    return "Neither file can be deleted: each is history on a target. Bring those targets to one history with a forward migration written by hand on the one that lacks the other change. okm help OKM1548 lists the steps.";
  }
  if (keeper.kind === "name" && unconfirmed(runs)) {
    const ids = group.ids.join(" and ");
    const where =
      runs?.nothingRead === true
        ? `Fix the target in okmodel.config.ts, then check which of ${ids} ran on it`
        : `Check which of ${ids} ran on ${(runs?.unread ?? []).join(", ")}`;
    return `Do not delete either file yet. ${where} (okm migrate status --target <name>), keep that one, and then delete the other file and its catalog and run okm generate again.`;
  }
  const kept = keeper.kind === "ran" ? keeper.id : group.ids[0];
  const removed = group.ids.filter((id) => id !== kept);
  const files = removed.map((id) => `${id}.sql and ${id}.catalog.json`).join(", ");
  return `Delete ${files}, then run okm generate again. It writes what the schema still needs on top of ${kept ?? "the first file"}. After merging two generate branches, fix schema.ts to declare both changes, run okm build, then generate.`;
}

/**
 * Refuses a directory that has migration files with a shared number.
 *
 * @param directory - Migrations directory
 * @param pending - When set, only a group with a member in this set is refused
 * @param runs - Ledger ids per readable target. The file that ran is the one kept
 * @throws OkmError OKM1548 naming the group and the file to delete
 */
export function assertNoSiblings(
  directory: string,
  pending?: ReadonlySet<string>,
  runs?: SiblingRuns,
): void {
  for (const group of siblingGroups(directory)) {
    if (pending !== undefined && !group.ids.some((id) => pending.has(id))) continue;
    throw new OkmError("OKM1548", siblingSentence(group, runs), {
      fix: { summary: siblingFix(group, runs) },
    });
  }
}

/** A provision or baseline mark that does not match the files. */
export type MarkGap =
  | {
      readonly kind: "sibling";
      /** The marked migration id. */
      readonly marked: string;
      /** Same-number files the target never ran. */
      readonly missing: readonly string[];
    }
  | { readonly kind: "gone"; readonly marked: string };

/**
 * Finds a `provisioned@` or `baselined@` mark that the files cannot honour.
 *
 * A mark stands for every file up to its id. When another file shares the
 * marked file's number, the target was installed from one sibling's head and
 * never ran the other. When the marked id is not a file, nothing says what
 * the mark covers, and replaying the files would start from the first one.
 *
 * @param files - Migration ids on disk
 * @param history - `migration_id` values in `okm_history`
 * @returns The first gap, or `undefined`
 */
export function markGap(files: readonly string[], history: readonly string[]): MarkGap | undefined {
  const known = new Set(files);
  const recorded = new Set(history);
  for (const entry of history) {
    const marked = plainMarkId(entry);
    if (marked === undefined) continue;
    if (!known.has(marked)) return { kind: "gone", marked };
    const group = siblingGroupsOf(files).find((candidate) => candidate.ids.includes(marked));
    if (group === undefined) continue;
    const missing = group.ids.filter((id) => id !== marked && !recorded.has(id));
    if (missing.length > 0) return { kind: "sibling", marked, missing };
  }
  return undefined;
}

/**
 * Whether a gap stops an apply.
 *
 * A sibling gap always does. A gone mark does when a pending file would run at
 * or before the marked number, because that is the file a replay would start
 * from. A pending file with a later number is the next migration after the
 * mark, so the mark still tells apply where to begin.
 *
 * @param gap - From {@link markGap}
 * @param pending - Ids of the migrations with a step still to apply
 * @returns `true` when apply must refuse
 */
export function markGapBlocks(gap: MarkGap, pending: Iterable<string>): boolean {
  if (gap.kind === "sibling") return true;
  const marked = migrationNumber(gap.marked);
  for (const id of pending) {
    const number = migrationNumber(id);
    if (number === undefined || marked === undefined ? id <= gap.marked : number <= marked) {
      return true;
    }
  }
  return false;
}

function migrationNumber(id: string): number | undefined {
  const digits = /^\d+/.exec(id)?.[0];
  return digits === undefined ? undefined : Number(digits);
}

/**
 * The refusal text for a gap.
 *
 * @param gap - From {@link markGap}
 * @returns The message and the fix
 */
export function markGapText(gap: MarkGap): {
  readonly message: string;
  readonly fix: string;
} {
  if (gap.kind === "gone") {
    return {
      message: `This target was provisioned from a file that is gone: ${gap.marked}. Nothing says what the files after it still have to apply.`,
      fix: `Restore ${gap.marked}.sql and ${gap.marked}.catalog.json from version control, or, when the database already matches the head snapshot, record that with okm migrate baseline. Replaying the migrations from the first file would fail on the objects that are already there.`,
    };
  }
  const list = gap.missing.join(" and ");
  return {
    message: `This target was provisioned from ${gap.marked}, and ${list} never ran on it. They were generated from the same parent, so ${gap.marked} does not contain what ${list} changes.`,
    fix: `Nothing is applied automatically. Delete ${list}.sql and ${list}.catalog.json and run okm generate to write what the schema still needs on top of ${gap.marked}, or run the missing change by hand and, once the database matches the head snapshot, record it with okm migrate baseline.`,
  };
}

function plainMarkId(id: string): string | undefined {
  const match = /^(?:provisioned|baselined)@(.+)$/.exec(id);
  return match?.[1];
}
