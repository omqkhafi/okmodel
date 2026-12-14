/**
 * Counts for one lifecycle property run.
 */

/** How one run finished. */
export type LifecycleReport = {
  /** Cases the property executed. */
  readonly ran: number;
  /** Cases that held the generate / check / apply / push invariants. */
  readonly passed: number;
  /** Cases skipped because a known bug matched the failure. */
  readonly known: number;
  /** Failures that are not on the known list. */
  readonly unknown: number;
};

/**
 * One line: cases run, passed, skipped as known, and unknown failures.
 *
 * @param report - Counters for the run
 * @returns The log line
 */
export function formatLifecycleReport(report: LifecycleReport): string {
  return `[lifecycle] ran=${String(report.ran)} passed=${String(report.passed)} known=${String(report.known)} unknown=${String(report.unknown)}`;
}

/**
 * Whether known skips sit above sampling noise around a 25% rate.
 *
 * The bound is the 25% mean plus three binomial standard deviations:
 * `N*0.25 + 3*sqrt(N*0.25*0.75)`. A flat quarter treats an ordinary draw as
 * drift. A generator that mostly hits known bugs still fails. Unknown
 * failures are not this check.
 *
 * @param report - Counters for the run
 * @returns `true` when known skips exceed that bound
 */
export function knownSkipExceedsBudget(report: LifecycleReport): boolean {
  if (report.ran === 0) return false;
  const mean = report.ran * 0.25;
  const spread = 3 * Math.sqrt(report.ran * 0.25 * 0.75);
  return report.known > mean + spread;
}

/** How long one case took and what it drew. */
export type LifecycleCaseTime = {
  /** Wall time of the case in milliseconds. */
  readonly ms: number;
  /** Feature tags of the case. */
  readonly tags: readonly string[];
};

/**
 * The slowest cases of a run, longest first, as `12.3s tag,tag;` entries.
 *
 * The run line names them so a slow run says which case to replay.
 *
 * @param cases - Time and tags of every case that ran
 * @param count - How many to name
 * @returns `slowest=[...]`, or `slowest=[]` when no case ran
 */
export function formatSlowestCases(cases: readonly LifecycleCaseTime[], count = 3): string {
  const slowest = [...cases]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, count)
    .map((item) => `${(item.ms / 1000).toFixed(1)}s ${item.tags.join(",")}`);
  return `slowest=[${slowest.join("; ")}]`;
}
