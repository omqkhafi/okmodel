# Deep tools only on demand

**Category:** Investigate
**Applies to:** Level 3 only

A CPU profile or a heap snapshot answers "where does the time go" after a suite has shown a difference. It is not part of a pull request check and it is not run to look for something.

## Bad

```ts
# profile every PR "just in case"
```

## Good

```ts
bun --cpu-prof-md ./packages/bench/src/client-cost.ts --runs 3     # after a suite showed a change
bun --heap-snapshot ./packages/bench/src/derive-cost.ts             # after heapSize moved
```

## How to measure

Name the suite row that moved first. Run the profile on the base and on the change, compare the top frames, and put the two files or the frames in the PR notes. No CI job runs these (PERF.md, Level 3).

## Source

- https://bun.sh/docs/project/benchmarking
- PERF.md, "Three levels"
