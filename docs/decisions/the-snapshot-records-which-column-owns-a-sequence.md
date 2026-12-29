# the-snapshot-records-which-column-owns-a-sequence — The snapshot records which column owns a sequence

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

PostgreSQL drops a sequence that a column owns when the column or its table is dropped. A plan that also writes `drop sequence` cannot run. Which column owns a sequence is not in the schema: it is what an earlier `alter sequence ... owned by` told the database, so a name or the current defaults cannot settle it. A sequence declared before any column used it has no owner, and a shared sequence keeps its first owner however the tables are ordered later.

A migration snapshot records the link as `ownedBy` on the sequence, a column or `"none"`. `okm generate` computes it from the previous snapshot and the statements of the new migration. `okm push` reads it from `pg_depend`. A snapshot written before the record gets it from the statements of the migration files up to it. A database provisioned from a snapshot owns each sequence as the snapshot says.

The record is left out of every catalog hash, so the startup hash of a schema that does not change stays the same.

A sequence that outlives its owner, because the schema still declares it or another default still reads it, is taken off the column with `owned by none` before the drop. It then has no owner. `drop sequence if exists` is not used: the step is not needed.
