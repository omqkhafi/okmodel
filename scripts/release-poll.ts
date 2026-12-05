/**
 * Polls the npm registry after a publish or a dist-tag change.
 *
 * The registry can answer E404 for a few seconds after `npm publish` has
 * succeeded. One instant read failed in two of the last three releases, so
 * the release jobs ask again every {@link POLL_INTERVAL_MS} for up to
 * {@link POLL_BUDGET_MS} and print what the registry returned on each try.
 */

/** Pause between two reads. */
export const POLL_INTERVAL_MS = 15_000;

/** Total time the registry gets to answer. Ten minutes. */
export const POLL_BUDGET_MS = 600_000;

/** One read: the value, or what the registry said instead. */
export type PollAttempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly detail: string };

/** Timing and output of one poll. Tests pass fakes. */
export type PollOptions = {
  readonly intervalMs?: number;
  readonly budgetMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
};

/**
 * Number of reads one poll makes: the first read, then one per interval.
 *
 * @param intervalMs - Pause between reads
 * @param budgetMs - Total time allowed
 * @returns The read count
 */
export function pollAttempts(
  intervalMs: number = POLL_INTERVAL_MS,
  budgetMs: number = POLL_BUDGET_MS,
): number {
  return Math.floor(budgetMs / intervalMs) + 1;
}

/**
 * The first line of a registry answer, for the attempt log.
 *
 * @param detail - Full answer
 * @returns One line, or `(empty answer)`
 */
function firstLine(detail: string): string {
  const line = detail
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ?? "(empty answer)";
}

/**
 * Reads until the registry answers, or the budget is spent.
 *
 * @param label - Name printed in front of each attempt
 * @param read - One read of the registry
 * @param options - Interval, budget, sleep and log. Defaults are the release values
 * @returns The value of the first successful read
 * @throws When every read failed. The message carries the last answer
 */
export async function pollRegistry<T>(
  label: string,
  read: () => Promise<PollAttempt<T>>,
  options: PollOptions = {},
): Promise<T> {
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const budgetMs = options.budgetMs ?? POLL_BUDGET_MS;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const log = options.log ?? ((line: string) => console.log(line));
  const total = pollAttempts(intervalMs, budgetMs);
  let last = "no attempt was made";
  for (let attempt = 1; attempt <= total; attempt++) {
    const result = await read();
    if (result.ok) {
      log(`[${label}] attempt ${String(attempt)}/${String(total)}: found`);
      return result.value;
    }
    last = result.detail;
    log(`[${label}] attempt ${String(attempt)}/${String(total)}: ${firstLine(result.detail)}`);
    if (attempt < total) await sleep(intervalMs);
  }
  throw new Error(
    `${label}: the registry did not answer after ${String(total)} attempts over ${String(budgetMs / 1000)} s. Last answer:\n${last}`,
  );
}
