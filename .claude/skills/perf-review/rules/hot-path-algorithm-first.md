# Algorithm before micro-tuning, in a hot path

**Category:** Investigate
**Applies to:** files listed in PERF.md only

A hot path that does O(n) work per call over a growing input beats nothing that a constant-factor trick can fix. Look at the complexity first, and only then at the constant. A claim needs a measurement from `perf-bench`.

## Bad

```ts
function findHandle(handles: Handle[], name: string) {
  return handles.find((handle) => handle.name === name); // O(n) per call
}
```

## Good

```ts
const byName = new Map(handles.map((handle) => [handle.name, handle] as const));
function findHandle(name: string) {
  return byName.get(name); // O(1) per call
}
```

## How to measure

Run the suite from PERF.md for the path, base and change, paired rounds (`bun ./scripts/perf-bench-pr.ts --base <sha> --suites <id>`). Scale the input (5, 30, 200 tables as `derive-cost.ts --tables`) and read whether the time grows with it. Without a listed hot path, skip this rule.

## Source

- PERF.md
- https://github.com/evanwashere/mitata
