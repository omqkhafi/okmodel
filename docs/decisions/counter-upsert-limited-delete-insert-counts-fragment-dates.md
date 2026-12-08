# counter-upsert-limited-delete-insert-counts-fragment-dates — Counter upsert, limited delete, insert counts, fragment dates

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Four additive write-API pieces. No new `ErrorKind`, no new registry code, and no change to the catalog hash or to the SQL of a form that already existed.

**A counter upsert is one statement.** `onConflict.update` already accepted a list of columns, copied from `excluded`. It now also accepts the object `update`'s `set` takes: a plain value, `inc`, `json.set`, `arr.append`, or `arr.remove`. The object is validated by the same `writeSet` path. `inc` adds to the stored column (`"rate_hits"."hits" + $n`), not to `excluded`. The call returns the row, as every other single insert does. `{ on, return: true }` stays `do nothing` plus a later lookup, and it is still refused together with `update` (OKM1120). A tenant unique keeps the tenant key in the conflict target, so a conflicting key under another tenant does not change this tenant's row.

**`delete` takes `limit`.** At most that many matching rows, with no `orderBy`. The rows are any matching rows. A bad bound is OKM1121, the same whole-number check an update claim uses. The statement selects `(tableoid, ctid)` under the filter, including the tenant predicate, and deletes those tids. A `USING` join of the same ids hashed the whole table (a sequential scan of 200,000 rows). The `IN` form is an index scan of the filter, a limit, and a tid scan. A lap that deletes fewer than `limit` is not the end of a batch while other writers can insert. The loop stops when `count` is 0.

**`{ returning: false }` on `insert` returns `{ count }`.** There is no `rows` on that type. An insert without `returning: false` keeps the row or the row list. `onConflict: "ignore"` counts rows inserted. A list is one statement per chunk, every chunk in one transaction, and the counts are summed. The chunk size is `WRITE_PARAM_BUDGET` (2,048 parameters), under the 65,533 driver ceiling.

**A `Date` in `fragment` binds as `timestamptz`.** The fragment compiler stores the ISO-8601 UTC string. Both SQL writers append `::timestamptz`. An invalid `Date` is OKM1125. The encoding is not in an adapter. The same rows come back on postgres.js, node-postgres, Bun.sql, and PGlite when the session `TimeZone` is `Asia/Riyadh`.

**A hand-written version column is not a version.** `.expect(1)` on `where: { id, version }` that matches nothing stays `not_found`. `versioned()` is what makes a stale write a `conflict`.

**Claim options already on `update`, and not extended here.** `lock: "skip"` together with `limit` claims that many unlocked rows (`FOR UPDATE SKIP LOCKED`). `version: "any"` is allowed only with those two and returns the claimed rows. `wait` on `update` is OKM1120. No other claim-style option was added.

**Breaking.** None. A column-list upsert, an insert that returns rows, a delete without `limit`, and a fragment that does not interpolate a `Date` keep their SQL and their result types.
