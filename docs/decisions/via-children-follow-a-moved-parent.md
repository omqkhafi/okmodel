# via-children-follow-a-moved-parent — Via children follow a moved parent

- **Status:** accepted
- **Area:** dialects, runtime
- **Supersedes:** none

---

Amends `decision:feed-tenant-is-the-scope-and-via-resolves-top-down` on its limit that moving a parent writes nothing for the rows under it.

**The problem.** A `via()` table stores its tenant when its own row is written. When a row above it changed tenant, the old tenant's consumer kept the keys and the new tenant's never got them.

**The trigger.** Every table that a fed `via()` table's path goes through gets `okm_via_move`, an after-update statement trigger with both transition tables. It pairs old and new rows on the declared key (the primary key without the tenant columns, which a move changes) and keeps the pairs whose tenant differs: the tenant columns on the tenant table, the joined path on a `via()` table. For each fed table below it, one statement writes a `delete` for the old tenant and then an `update` for the new one, joining down at most three to-one steps, and notifies both tenants. No subquery runs per row. A table with no feed in between needs nothing of its own: the join goes through it.

**Two kinds of query on purpose.** A cached plpgsql plan is sized by the first statement of the session, and a one-row plan over transition tables is a nested loop: with a cached write, moving 10,000 rows in one statement took 76 seconds. So the write runs through `execute`, which plans it for the rows at hand. It runs only when a tenant moved, and that test is a static `except` of the old and new tenant columns: `except` never loops, so its plan can be cached, and an ordinary update of a path table pays about 40 µs for it (about 120 µs when the test ran through `execute` too).

**Limits.** A push-only `via()` table gets no trigger; its watchers see the move at a floor run. The writing role needs `select` on the tables below the one it updates. A move that changes the paired key or the referenced column in the same statement is not followed. Rows moved before the trigger existed are not repaired.
