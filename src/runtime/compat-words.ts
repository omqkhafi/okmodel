/**
 * Words shared by `connect()` and `okm migrate status` (D197).
 *
 * The startup check and the status command name the same situations.
 * A failed step adds the resume hint status prints. The history columns the
 * startup check reads are here too, because `okm migrate apply` grants them.
 */

/**
 * Coarse status of one target.
 *
 * `kind` says expand or contract when the state is behind or ahead.
 * `resume` is set when a migration stopped between steps. The CLI sentence is built from these.
 */
export const Compat = Object.freeze({
  /** The files and the history agree. */
  current: Object.freeze({ "~compat": "current" as const }),
  /** The database is missing migrations. */
  behind: Object.freeze({ "~compat": "behind" as const }),
  /** The database has expand history the files do not. */
  ahead: Object.freeze({ "~compat": "ahead" as const }),
  /** The files and the history cannot be lined up, or the extra history is not expand. */
  diverged: Object.freeze({ "~compat": "diverged" as const }),
});

/** One member of {@link Compat}. */
export type CompatState = (typeof Compat)[keyof typeof Compat];

/**
 * The `okm_history` columns `historySql()` selects and sorts by.
 *
 * Apply grants `SELECT` on these to the roles that connect, and a refused read names them
 * (`decision:connecting-roles-read-four-history-columns`).
 */
export const HISTORY_COLUMNS = "migration_id, step_index, class, catalog_hash";

/** The database and the app record the same catalog. */
export const CURRENT = "current";

/** Pending migrations are expand only. */
export const BEHIND_EXPAND = "behind by expand";

/** A pending migration is not expand. */
export const BEHIND_CONTRACT = "behind by contract";

/** The database has expand migrations the app does not. */
export const AHEAD_EXPAND = "ahead by expand";

/** The database has a contract migration the app does not. */
export const AHEAD_CONTRACT = "ahead by contract";

/**
 * Status text for a migration that stopped mid-way.
 *
 * @param step - Zero-based step that has no `okm_history` row
 * @returns The state, including the resume hint
 */
export function failedAt(step: number): string {
  return `failed at step ${String(step)} (resume with okm migrate apply)`;
}
