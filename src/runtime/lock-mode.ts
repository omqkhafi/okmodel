/**
 * Row-lock and claim constants (`okmodel/pg/lock`).
 *
 * A string is not a member. `find` and `update` read the tag, so two installs agree, and a
 * misspelling is OKM1120 naming the constant. This file imports nothing: the lock planner and
 * the version check load it, and an app that never claims a row does not.
 */

/** The fix for a `wait` that is not a `Wait` member. `find` and `advisoryLock` share it. */
export const WAIT_FIX = 'Pass Wait.nowait or Wait.skip from "okmodel/pg/lock".';

/** One read lock. `~lock` is the word `FOR` uses. */
export type LockMode = { readonly "~lock": "update" | "share" };

/** What a locked read does when another transaction holds the row. */
export type WaitMode = { readonly "~wait": "nowait" | "skip" };

/** The claim that skips the version check. */
export type VersionAny = { readonly "~version": "any" };

/**
 * `FOR UPDATE` or `FOR SHARE` on `find` inside `tx()`.
 *
 * A write does not take `lock`. It claims rows with {@link Wait.skip}.
 */
export const Lock = Object.freeze({
  /**
   * `FOR UPDATE`. Another transaction cannot update, delete, or lock the row until this one ends.
   */
  update: Object.freeze({ "~lock": "update" }) as { readonly "~lock": "update" },
  /**
   * `FOR SHARE`. Another transaction cannot update or delete the row until this one ends.
   * Other share locks can.
   */
  share: Object.freeze({ "~lock": "share" }) as { readonly "~lock": "share" },
});

/**
 * What happens when a row is already locked.
 *
 * On a read it needs {@link Lock}. On an update, `skip` claims up to `limit` rows and leaves
 * the ones another transaction holds.
 */
export const Wait = Object.freeze({
  /**
   * Fail at once when a row is locked. The error kind is `lock_timeout`.
   */
  nowait: Object.freeze({ "~wait": "nowait" }) as { readonly "~wait": "nowait" },
  /**
   * Leave a locked row out. On `find` this is `SKIP LOCKED`. On `update` it claims up to `limit` rows.
   */
  skip: Object.freeze({ "~wait": "skip" }) as { readonly "~wait": "skip" },
});

/**
 * `version` on an update that claims rows.
 *
 * `any` skips the check you read, bumps the stored version, and needs `wait: Wait.skip` and `limit`.
 */
export const Version = Object.freeze({
  /**
   * Skip the version check, claim the rows, and bump the version.
   * Requires `wait: Wait.skip` and `limit`. A miss is an empty array.
   */
  any: Object.freeze({ "~version": "any" }) as { readonly "~version": "any" },
});
