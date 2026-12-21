# Parallel independent awaits

**Category:** Recommended
**Applies to:** every file

Two awaits that do not depend on each other take the sum of their times when written one after the other, and the longer of the two when started together. The fix is also easier to read.

## Bad

```ts
const user = await db.users.one({ where: { id } });
const plan = await db.plans.one({ where: { id: planId } });
```

## Good

```ts
const [user, plan] = await Promise.all([
  db.users.one({ where: { id } }),
  db.plans.one({ where: { id: planId } }),
]);
```

## How to measure

Count round trips: `bun ./packages/bench/src/round-trips.ts` (needs `bun run db:up`) and `tests/fixtures/wire-counts.json`. Parallel statements on one connection are sent in order, so the saving is on a pool or across connections: check the driver. Time the two forms with `perf-bench` before claiming a number.

## Source

- https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all
- tests/fixtures/wire-counts.json
