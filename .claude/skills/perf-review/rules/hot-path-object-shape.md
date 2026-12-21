# Stable object shape, in a hot path

**Category:** Investigate
**Applies to:** files listed in PERF.md only

An engine optimizes property access for objects that are built with the same keys in the same order. Adding keys later, deleting keys, or building objects in several orders makes the access slower. It is real in a loop that runs millions of times and invisible elsewhere.

## Bad

```ts
function row(a: string, b?: number) {
  const out: Record<string, unknown> = {};
  out.a = a;
  if (b !== undefined) out.b = b; // two shapes from one function
  return out;
}
```

## Good

```ts
function row(a: string, b: number | undefined) {
  return { a, b }; // one shape, always both keys
}
```

## How to measure

Measure with the suite that covers the path, paired rounds, median and spread. Do not trust the source alone: `bun --cpu-prof-md` on the suite (Level 3) shows whether the function is hot at all, and a change under the suite noise threshold is not a finding.

## Source

- https://v8.dev/docs/hidden-classes
- PERF.md
