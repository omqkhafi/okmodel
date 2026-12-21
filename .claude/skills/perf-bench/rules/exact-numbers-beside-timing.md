# Exact numbers beside the timing

**Category:** Recommended
**Applies to:** every claim

Timing moves with the machine. Bytes, module count, and round trips do not. State them next to the timing so a reader can check the claim on another machine. `bun:jsc` `heapSize()` moves with the allocator and with `gc` timing: say that, take the median of fresh processes.

## Bad

```ts
"startup is faster";
```

## Good

```ts
okmodel/pg: 48 files, 314,724 B (was 48, 314,724 B)
round trips for db.kv.one: 1 (was 1)
cold import: 5.7 ms median of 10 fresh processes
```

## How to measure

Files and bytes: `bun ./scripts/entry-cost.ts report`. Round trips: `tests/fixtures/wire-counts.json`. Cold import: `bun ./packages/bench/src/cold-import.ts`. Heap: `import { heapSize } from "bun:jsc"` after `Bun.gc(true)`, in a fresh process, median of several.

## Source

- PERF.md, "Exact numbers"
- https://bun.sh/docs/api/utils (bun:jsc)
