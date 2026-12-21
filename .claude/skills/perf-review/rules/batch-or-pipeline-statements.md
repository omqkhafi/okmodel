# Batch or pipeline statements

**Category:** Recommended
**Applies to:** every file that writes many rows

N single-row writes are N round trips. One multi-row insert, a `unnest` array, or a pipelined batch is one. Keep the batch bounded (parameter limit) and inside a transaction when it must be atomic.

## Bad

```ts
for (const row of rows) {
  await db.events.insert(row);
}
```

## Good

```ts
await db.events.insert(rows); // one statement, many rows (chunk by the parameter limit)
```

## How to measure

Round trips and statements: `bun ./packages/bench/src/round-trips.ts`, `tests/fixtures/wire-counts.json`. Time with `perf-bench` on 1, 100, and 1,000 rows and report the exact statement count beside the timing.

## Source

- https://www.postgresql.org/docs/current/libpq-pipeline-mode.html
- https://www.postgresql.org/docs/current/populate.html
