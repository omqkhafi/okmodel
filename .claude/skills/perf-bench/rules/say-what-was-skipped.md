# Say what was skipped

**Category:** Recommended
**Applies to:** every report

A measurement that skipped a suite, a driver, a runtime, or a size is still a measurement. A reader who is not told assumes it was run.

## Bad

```ts
Measurements: derive is unchanged.
```

## Good

```ts
Measurements: derive, 30 tables, 5 rounds, unchanged within noise.
Skipped: derive at 5 and 200 tables, client-cost and hot-path (need a database, not up here).
```

## How to measure

List every suite in PERF.md for the touched path, mark it ran or skipped, and give the reason for each skip in the PR body.

## Source

- PERF.md, "Path to suite"
