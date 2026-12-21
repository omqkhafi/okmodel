# Micro-optimizations are not rules

**Category:** Investigate
**Applies to:** only inside a path listed in PERF.md and measured

Avoiding closures, avoiding array chaining (`map`, `filter`, `reduce`), pooling objects, banning `try`/`catch`, and hand-written loops are not review rules. Modern engines inline closures and optimize `try`/`catch`, and the readable form is the default. A review does not ask for any of them. At most it records an Investigate row for one inside a hot path, when a profile or suite shows the function and the cost.

## Bad

```ts
// a review comment that says "use a for loop, filter().map() is slow",
// on a function that runs once per request, with no measurement
```

## Good

```ts
// leave the readable code. If the function is in PERF.md and a suite shows it:
// write the loop, run the suite, report the median and the spread in the PR body
```

## How to measure

Only when the function is listed in PERF.md: `perf-bench` on the suite, paired rounds, the change above the noise threshold and above the two spreads. Otherwise there is nothing to measure and nothing to say.

## Source

- PERF.md
- https://github.com/evanwashere/mitata
