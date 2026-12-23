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
