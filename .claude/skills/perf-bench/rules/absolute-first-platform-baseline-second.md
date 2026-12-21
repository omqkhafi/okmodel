# Absolute numbers first, platform baseline second

**Category:** Recommended
**Applies to:** every measurement

An absolute number (ns per call, bytes, round trips) says what a call costs. A platform baseline (the raw driver call, `crypto.randomUUID`, the earlier decoder) says how much of it is OKModel. A ratio alone hides both.

## Bad

```ts
client.one   1.9x slower than before
```

## Good

```ts
client.one   18.3 us per call (median of 7, spread 4%)
raw driver   14.1 us per call, same SQL, same connection
OKModel      4.2 us per call over the driver
```

## How to measure

`bun ./packages/bench/src/hot-path.ts` prints raw, adapter, and client for each driver (needs `bun run db:up`). `client-cost.ts` removes the wire. The suites in PERF.md name their baseline row.

## Source

- PERF.md, "Hot paths"
- packages/bench/src/hot-path.ts
