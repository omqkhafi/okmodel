# Cache keys carry tenant and permissions

**Category:** Recommended
**Applies to:** every file that caches

A cache that is keyed by the query alone serves one tenant's rows to another, or a privileged result to an unprivileged caller. The key includes whatever changes the answer: tenant, role, and the permission set. This is a correctness rule with a performance cause.

## Bad

```ts
const cache = new Map<string, Row>();
const key = `invoice:${id}`;
```

## Good

```ts
const key = `${tenantId}:${roleSetHash}:invoice:${id}`;
```

## How to measure

A test that reads the same id as two tenants and as two roles and asserts different results (a behavioural test on a real database). There is nothing to time: a miss costs a query, a wrong hit is a data leak.

## Source

- docs/okmodel-api-design.md (tenancy)
- PERF.md
