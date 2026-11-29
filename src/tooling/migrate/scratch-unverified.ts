/**
 * What `okm check` says about a scratch check that did not run.
 *
 * Kept apart from `scratch-check.ts`, which reaches the database client, so
 * the rules and the browser bundle can name a skip without loading it.
 */

/** The command that installs the scratch database this check needs. */
export const PGLITE_FIX = "bun add -d @electric-sql/pglite";

/**
 * A check that did not run, and what that leaves unproven.
 *
 * `okm check` prints it as OKM2213 and exits as it would have. It is a skip,
 * never a pass: apply still gets PostgreSQL's own answer.
 */
export type Unverified = {
  /** What was not verified, for example `index posts_lower_idx`. */
  readonly what: string;
  /** What makes the check run: a command, or a change to the setup. */
  readonly fix: string;
};

/**
 * The sentence `okm check` prints for a skipped check.
 *
 * @param item - The check that did not run
 */
export function unverifiedReason(item: Unverified): string {
  const base = `${item.what} was not verified here. PostgreSQL still refuses a non-immutable expression when apply runs it inside the migration transaction.`;
  return item.fix === PGLITE_FIX ? base : `${base} To verify it here: ${item.fix}.`;
}

/**
 * What an expression on an extension type needs to be checked.
 *
 * Used as the `fix` of an {@link Unverified} item: an in-memory scratch
 * database cannot install an extension, so the check needs a database that
 * can.
 */
export const NEEDS_DATABASE =
  "set defineConfig({ database }) to a database where the role can create the extension";
