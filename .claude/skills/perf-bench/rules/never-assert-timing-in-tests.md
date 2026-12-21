# Never assert a timing in a test

**Category:** Avoid
**Applies to:** every test

A timing assertion fails on a slow runner and passes on a fast one. It tests the machine. A test can assert an exact number (bytes, files, round trips, a call count). Repository rule 9: no timing ceiling.

## Bad

```ts
expect(performance.now() - started).toBeLessThan(5);
```

## Good

```ts
expect(trips).toBe(1); // round trips
expect(entry.ids.length).toBe(48); // files (report-only in entry-cost)
```

## How to measure

`rg -n "toBeLessThan\\(.*(performance|Date\\.now|elapsed|ms)" tests scripts` lists assertions on time. A guard on a time budget that protects against a hang (a 60 s timeout) is a timeout, not a ceiling.

## Source

- docs/rules.md rule 9
- decision:baselines-report-and-only-absolute-and-purity-gates-block
