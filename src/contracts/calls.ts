/**
 * What a call guard sees, how each client method is classified, and `guarded()`.
 *
 * `db.use(guarded(fn))` calls `fn` with one {@link Call} before the client builds a
 * statement. This module imports only contracts, so a tool can read it without the
 * runtime: `import { callKinds, guarded } from "okmodel/calls"`.
 */

export { guarded, type GuardState } from "./guard.js";
export type { ClientFeature } from "./feature.js";

/**
 * What a call does to the database.
 *
 * - `read` selects rows and changes nothing.
 * - `write` changes data, takes a lock, or has an effect outside the caller.
 * - `raw` runs SQL the application wrote.
 */
export type CallKind = "read" | "write" | "raw";

/** One call a client is about to make. `table` is absent on a client-level call. */
export type Call = {
  readonly kind: CallKind;
  /** The client method, for example `find`, `insert`, `archive`, or `raw`. */
  readonly method: string;
  readonly table?: string;
};

/**
 * Decides whether a call may go on. It refuses by throwing, and must return at once.
 *
 * What it throws reaches the caller unchanged.
 */
export type CallGuard = (call: Call) => void;

/**
 * The kind of each method a client can have.
 *
 * A method this list does not name is reported as `write`, so a guard that
 * allows only `read` stays closed for it. `find` with a `lock` is reported as
 * `write`, because it takes row locks.
 */
export const callKinds = {
  find: "read",
  one: "read",
  count: "read",
  exists: "read",
  page: "read",
  aggregate: "read",
  descendants: "read",
  ancestors: "read",
  watch: "read",
  until: "read",
  insert: "write",
  update: "write",
  delete: "write",
  archive: "write",
  restore: "write",
  sync: "write",
  move: "write",
  refresh: "write",
  batch: "write",
  advisoryLock: "write",
  notify: "write",
  procedure: "write",
  raw: "raw",
} as const satisfies Readonly<Record<string, CallKind>>;
