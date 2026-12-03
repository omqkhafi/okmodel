/**
 * Channel quoting for a dedicated LISTEN connection.
 *
 * The opener registry lives in `client.ts`, which the connect entry already
 * loads. This file is imported by the driver openers and `watch`.
 */

/** Quotes a channel for `LISTEN`. A colon is legal inside the quotes. */
export function quoteChannel(channel: string): string {
  return `"${channel.replaceAll('"', '""')}"`;
}

/**
 * Rejects when `work` takes longer than `timeoutMs`. The timer never outlives either.
 *
 * @param work - A step on the listen connection
 * @param timeoutMs - How long it may take
 * @returns Resolves when `work` does
 */
export function withTimeout(work: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("The listen heartbeat timed out.")), timeoutMs);
    work.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
