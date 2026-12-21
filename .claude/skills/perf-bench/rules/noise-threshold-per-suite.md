# A noise threshold per suite, 5 percent until measured

**Category:** Recommended
**Applies to:** every suite

A change smaller than the suite's own run-to-run variation is not a result. Each suite has a threshold. It starts at 5 percent and is replaced by a measured value (A/A runs on the CI runner), written in `scripts/perf-suites.ts`.

## Bad

```ts
"it is 2 percent faster"   # on a suite whose A/A spread is 6 percent
```

## Good

```ts
change +9.0%, threshold 5%, spread base 8% / change 7%  ->  noise
```

## How to measure

Run the suite A/A at least 10 rounds on the runner and take the largest spread as the threshold. Record it in `scripts/perf-suites.ts` with the date.

## Source

- scripts/perf-suites.ts
- scripts/perf-bench-pr.ts (`compare`)
