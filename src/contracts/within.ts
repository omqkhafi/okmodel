/** A bounded wait, for `close()`. */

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
