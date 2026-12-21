# No unbounded lists

**Category:** Avoid
**Applies to:** every file that reads many rows

A read with no limit returns every row that exists today and more next year. Page it, stream it, or cap it.

## Bad

```ts
const everything = await db.events.find({ where: { tenantId } });
```

## Good

```ts
const page = await db.events.find({
  where: { tenantId },
  orderBy: { id: "asc" },
  limit: 100,
});
// or iterate with a stream / cursor for a full scan
```

## How to measure

Run the call against a table with 10,000 and 100,000 rows and read the rows returned and the time. A `limit`, a page, or a stream bounds both. `EXPLAIN (ANALYZE, BUFFERS)` on the statement shows the scan.

## Source

- https://www.postgresql.org/docs/current/queries-limit.html
