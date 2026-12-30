# an-index-of-a-partitioned-table-is-dropped-plainly — An index of a partitioned table is dropped plainly

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

PostgreSQL refuses `drop index concurrently` on the index of a partitioned table (`0A000`), on every major. OKM wrote that statement, and the probe that runs after a failed concurrent step looked for the name among plain indexes only. A partitioned index has another `relkind`, so the probe found nothing and recorded the refused drop as applied.

The drop of such an index is now `drop index`, under `ACCESS EXCLUSIVE` on the table and its partitions. It removes catalog rows and reads no data, so the lock is short once it is granted. Detaching each partition index first would not help: PostgreSQL has no statement that detaches one. An index of a plain table keeps `concurrently`.

A probe answers from the relation that has the name, whatever its kind. An index that is there means the drop did not happen, and a relation that is not an index is `unknown`, so apply stops. A create that left the parent index invalid is `unknown` too, not a partial build to drop: its partitions can hold finished builds.

A database where 0.12.4 recorded the refused drop still has the index, and its history says it is gone. Editing the history would hide that. When a target can be read, `okm generate` looks for an index whose concurrent drop is in `okm_history` and that is still there as a partitioned index, and starts the migration with `drop index if exists`. On a database that never had the leftover the statement does nothing, so one file runs on all of them.

`create index ... on only` a partitioned table is not OKM1534, because it builds nothing. `only` on a plain table, and the statement without `only` on a partitioned one, still are.
