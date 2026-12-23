/** The bounds of `close()`. */

/**
 * How long `close()` gives what the caller has running, a statement or a `watch` handler,
 * counted from the call. postgres.js `end({ timeout })` took the same five seconds before the
 * other adapters had a bound (decision:close-ends-what-is-still-open-after-five-seconds).
 */
export const CLOSE_GRACE_MS = 5_000;

/**
 * Waits for `work` to settle, for at most `ms`. The timer never outlives the wait.
 *
 * @param work - What to wait for. Its rejection counts as settled and is not rethrown
 * @param ms - The longest wait
 * @returns `false` when the deadline came first
 */
export function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms, false);
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    work.then(done, done);
  });
}

/**
 * Ends a pool whose wrapper lets the startup check finish first (Neon).
 *
 * The check gets `graceMs`. One that has not settled by then is given up, and the pool ends
 * with no grace.
 *
 * @param check - Settles when the check has
 * @param graceMs - What `close()` gives the check, then what the pool is closed with
 * @param end - Closes the wrapped pool
 * @param giveUp - Aborts what the check still has open
 */
export async function closeAfterCheck(
  check: Promise<unknown>,
  graceMs: number = CLOSE_GRACE_MS,
  end: (graceMs: number) => Promise<void>,
  giveUp?: () => void,
): Promise<void> {
  if (await settledWithin(check, graceMs)) return end(graceMs);
  giveUp?.();
  return end(0);
}
