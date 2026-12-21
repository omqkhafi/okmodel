# Per-call allocation, in a hot path

**Category:** Investigate
**Applies to:** files listed in PERF.md only

A hot function that builds a new array, object, closure, or string on every call pays allocation and collection time. Hoisting a constant or reusing a buffer removes it. This is about a measured allocation in a listed path, not a ban on allocating. It is not a reason to pool objects in general.

## Bad

```ts
function quote(name: string) {
  const unsafe = /[^a-z0-9_]/; // a new regex per call
  return unsafe.test(name) ? `"${name}"` : name;
}
```

## Good

```ts
const UNSAFE = /[^a-z0-9_]/;
function quote(name: string) {
  return UNSAFE.test(name) ? `"${name}"` : name;
}
```

## How to measure

Suite for the path, paired rounds, plus an exact number beside the timing: `bun:jsc` `heapSize()` after `Bun.gc(true)` in the same process, median of several fresh processes (it moves with the allocator). `bun --heap-snapshot` on demand shows what is allocated.

## Source

- PERF.md
- https://bun.sh/docs/project/benchmarking
