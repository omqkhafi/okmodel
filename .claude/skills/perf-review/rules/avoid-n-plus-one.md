# No N+1 queries

**Category:** Avoid
**Applies to:** every file that queries

One query for a list and one more per row turns a list of 100 into 101 round trips. Load the related rows in one statement (an include, a join, `inList`).

## Bad

```ts
const orders = await db.orders.find({ where: { open: true } });
for (const order of orders) {
  order.customer = await db.customers.one({ where: { id: order.customerId } });
}
```

## Good

```ts
const orders = await db.orders.find({
  where: { open: true },
  include: { customer: true },
});
```

## How to measure

Round trips per operation: `bun ./packages/bench/src/round-trips.ts` and `tests/fixtures/wire-counts.json`, or `onQuery` counting statements in a test. The count must not grow with the list length.

## Source

- https://www.postgresql.org/docs/current/libpq-pipeline-mode.html
- tests/fixtures/wire-counts.json
