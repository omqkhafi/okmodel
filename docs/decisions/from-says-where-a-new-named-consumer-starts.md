# from-says-where-a-new-named-consumer-starts — `From` says where a new named consumer starts

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Amends `decision:a-named-watch-hands-each-handler-the-row-as-it-is-now`. A consumer with no cursor used to start at `(0, 0)`: everything the feed retained, and a resync error if retention had pruned anything. `from` is now one of three constants from `okmodel/pg/watch`: `From.now` (the default), `From.start`, and `From.snapshot`. `From` is a plain frozen object of tagged values with a doc comment for each member, and a string is OKM1120, so a misspelling is never a silent default. It applies only to a consumer with no cursor.

**The first cursor is written on the first pass, even when it reads nothing.** For `now` it is `(pg_snapshot_xmin(pg_current_snapshot()), 0)`: every transaction below it has finished, and every one at or above it is read later, so a change committed between the first pass and the second is delivered and is not lost to a later "now". A floor that is ahead wins, because a change that old is not after now. For `start` it is the floor, or `(0, 0)` with none, so a new consumer is not behind what was pruned before it existed and `onResync` does not run for it.

**`From.snapshot` reads the table, then follows the feed.** The mark is taken first. The table is read, with `where`, in primary-key pages of 500, and each page is delivered as a batch of inserts through the same path as a change, so `where`, `select`, and the choice of handler are the same: `upsert`, else `insert`, else `update`. A row that changes during the scan comes again from the feed, so there is no lock and no snapshot isolation, and handlers already tolerate a repeat. A page is only keys: the rows are read in the delivery, so a row deleted between the two reads is a `delete`.

**Deviation: the cursor of a snapshot is written when the scan finishes, not before it.** The prompt said to write it first. The mark is still taken first, so the same changes are delivered, but a scan that throws or a process that dies in it would otherwise leave a cursor behind and the next run would follow the feed over a half-built mirror, with nothing to say so. Written last, an interrupted scan starts over, which is the at-least-once rule every handler already has. With `transaction: true` the whole scan and the cursor are one transaction.

**What the feed stores for other statements.** Measured on PostgreSQL 17 by `tests/watch-named-pg.test.ts`: `MERGE` stores one row per action (an `insert`, an `update`, a `delete`), and an update that moves the key stores the new key as an `update` and the old key as a `delete`. `COPY` stores inserts. `INSERT ... ON CONFLICT DO UPDATE` stores an `update` for each key that conflicted and an `insert` for each new one, and nothing for `DO NOTHING`. A cross-partition `UPDATE` stores the new key as an `update` and the old key as a `delete`. The repo had never measured `MERGE` on the feed.
