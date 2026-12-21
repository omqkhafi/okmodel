# Paired interleaved rounds, median and spread

**Category:** Recommended
**Applies to:** every base-against-change claim

Two runs, one after the other, compare the machine at two moments. Alternate base and change inside each round, flip the order every round, and report the median and the spread (min to max over the median).

## Bad

```ts
bun bench.ts   # on main
bun bench.ts   # on the branch, ten minutes later
```

## Good

```ts
bun ./scripts/perf-bench-pr.ts --base <sha> --suites uuid-codec --rounds 5
# base, PR, PR, base, base, PR, ... one runner, median and spread per row
```

## How to measure

A run of the same commit on both sides (A/A) must show every row as noise. On 2026-12-21 two identical checkouts, 20 rows: at 3 rounds one row passed the larger spread alone, and at 5 rounds with the two spreads added none was called. If an A/A run calls a row, the rounds are too few or the suite is too noisy.

## Source

- scripts/perf-bench-pr.ts
- PERF.md, "Path to suite"
