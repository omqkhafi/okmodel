/**
 * Where a named watch starts when it has no cursor yet.
 *
 * `From` is a plain frozen object of three tagged values. A string is not accepted in its place
 * (OKM1120), so a misspelling is a compile error and a runtime refusal, never a silent default.
 * The tag is read by name, so two installs of the package agree on what a value means.
 */

/** One start point. `~from` is the tag the runner reads. */
export type WatchFrom = { readonly "~from": "now" | "start" | "snapshot" };

/**
 * Where a named subscription starts. It applies only to a consumer with no cursor yet: a consumer
 * that has one continues from it.
 */
export const From = Object.freeze({
  /**
   * Only changes committed after the first pass. Nothing from before is delivered. This is the
   * default.
   */
  now: Object.freeze({ "~from": "now" }) as { readonly "~from": "now" },
  /**
   * Every change the feed still retains (see `keep`), then the changes after. A consumer that
   * starts here does not trigger `onResync` for what was pruned before it existed.
   */
  start: Object.freeze({ "~from": "start" }) as { readonly "~from": "start" },
  /**
   * The whole table (with `where`), then the changes after. The rows arrive as inserts, or as
   * upserts when the handlers have `upsert`, in primary-key pages. A row that changes during the
   * scan arrives again from the feed, so handlers must tolerate a repeat. A scan that fails or is
   * interrupted starts over on the next run: the cursor is written when the scan finishes.
   */
  snapshot: Object.freeze({ "~from": "snapshot" }) as {
    readonly "~from": "snapshot";
  },
});

/**
 * Reads the start point from an option value.
 *
 * @param value - What the caller passed as `from`
 * @returns The start point, or `undefined` when the value is not one of the `From` constants
 */
export function fromOf(value: unknown): "now" | "start" | "snapshot" | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const tag = (value as { readonly "~from"?: unknown })["~from"];
  return tag === "now" || tag === "start" || tag === "snapshot" ? tag : undefined;
}

/**
 * What a named watch does when the cursor is behind the oldest retained change.
 *
 * A function is the other accepted value: it rebuilds, then the cursor moves to the floor.
 */
export const Resync = Object.freeze({
  /** Continue from the oldest change the feed still has. */
  restart: Object.freeze({ "~resync": "restart" as const }),
});

/** One member of {@link Resync}. */
export type ResyncMode = (typeof Resync)[keyof typeof Resync];
