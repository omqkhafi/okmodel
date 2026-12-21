---
name: perf-bench
description: Measure a speed claim in OKModel with paired base-against-change rounds, median and spread, and exact numbers beside the timing. Use for any statement that something is faster or slower, and before putting a number in a pull request body.
---

# perf-bench

Evidence before optimizing. Readability is never traded for an unmeasured gain. One question per session. A timing is a report: never assert one in a test.

## Workflow

1. **Write the question** in one line: "Does `decodeUuid` get slower with this change?" Note the time. Stop and write a note in the pull request body at 15 minutes (`rules/one-question-per-session.md`).
2. **Pick the suite** from the path-to-suite table in `PERF.md` (`scripts/perf-suites.ts`). A path with no suite has no measured hot path: say so and stop, or add the suite as its own change.
3. **Absolute first, platform baseline second.** Run the suite once and read the absolute number (ns or µs per call). Then read the platform baseline row the suite names (the raw driver call, `crypto.randomUUID`, the earlier implementation).
4. **Base against change, paired and interleaved.** `bun ./scripts/perf-bench-pr.ts --base <sha> --suites <id> --rounds 5` alternates base and change inside each round and flips the order every round, on one machine. Read the median and the spread per row. A row is called only when the change is larger than the suite's noise threshold (5 percent until measured) and than the two spreads added. For a suite with no runner support (it needs `bun run db:up`), run the base and the change by hand in the same alternating order and compute the same medians.
5. **Exact numbers beside the timing:** bytes and files (`bun ./scripts/entry-cost.ts report`), modules, round trips (`tests/fixtures/wire-counts.json`, `round-trips.ts`), heap (`bun:jsc` `heapSize()` after `Bun.gc(true)`, fresh processes, median; it moves with the allocator, say so).
6. **Deep tools only on demand** (`bun --cpu-prof-md`, `bun --heap-snapshot`), after a suite row moved and to find why.
7. **Report** in the pull request body under Measurements: before, after, delta, the command, the rounds, the spread, the noise threshold, and **what was skipped and why**.

## Limits

- Never assert a timing in a test. A test may assert bytes, files, round trips, and call counts.
- Timings are one machine and indicative. A CI runner and a laptop disagree. Compare base and change on the same one.
- A new suite follows `rules/mitata-with-warmup-and-json.md`: `do_not_optimize`, warmup, JSON out. It needs no database if it is to run in `perf / bench`.
- A change inside the noise threshold is "no measured change", not "faster".

## Rules

| Rule                                                                                                 | Category    |
| ---------------------------------------------------------------------------------------------------- | ----------- |
| [Absolute numbers first, platform baseline second](rules/absolute-first-platform-baseline-second.md) | Recommended |
| [Deep tools only on demand](rules/deep-tools-on-demand.md)                                           | Investigate |
| [Exact numbers beside the timing](rules/exact-numbers-beside-timing.md)                              | Recommended |
| [mitata with `do_not_optimize`, warmup, and JSON out](rules/mitata-with-warmup-and-json.md)          | Recommended |
| [Never assert a timing in a test](rules/never-assert-timing-in-tests.md)                             | Avoid       |
| [A noise threshold per suite, 5 percent until measured](rules/noise-threshold-per-suite.md)          | Recommended |
| [One question per session, stop at 15 minutes](rules/one-question-per-session.md)                    | Recommended |
| [Paired interleaved rounds, median and spread](rules/paired-interleaved-rounds.md)                   | Recommended |
| [Say what was skipped](rules/say-what-was-skipped.md)                                                | Recommended |
