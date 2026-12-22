# table-tenancy-is-a-row-in-okm-meta — Table tenancy is a row in okm_meta

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

Replaces the reading of watch trigger bodies that `okm pull` used for `columnTenancy()`, `compositeTenancy()`, and `via()`. That read a tenant table only when it was watched, gave up on a `via()` table with two foreign key routes, and broke on any change to the trigger text.

**The record.** One row of `okm_meta`, id `tenancy`, holds JSON in `catalog_hash`: the factory, the key columns in order, the key type, and for each table `tenant`, `global` with its reason, or `via` with its steps, all by SQL name. A schema without tenancy writes `tenancy: null`, so a missing row means a database migrated before the row existed.

**Why okm_meta.** `apply` and `push` already write it, every managed role already has `select` on it, and a role needs no new grant after an upgrade. A table comment belongs to the author, and the planner compares it. A new ledger table or a new column needs DDL, grants, and a reserved name on every existing ledger. `okm_steps` holds a step only while it is unfinished.

**Who writes it.** `migrate apply` (including an empty database and a run with nothing pending), `push`, `provision`, `migrate baseline`, and `migrate resolve` when the step is the last one of the last migration. It is written only when the schema's catalog hash is the head snapshot's, or the config names `external`, so an edit that was not generated is not recorded. It is not a plan step and is not part of the catalog hash. An unchanged record is not rewritten.

**Reading it.** `okm pull` checks the record against the tables it read and writes no tenancy, with the reason, where they disagree. A table the record does not name is a tenant table when it carries the keys and `global()` when it does not. A ledger with a `head` row and no record gets one notice that names the tables. `okm check` prints an information line when a schema with tenancy finds the record missing or different. `rlsTenancy()` is still read from its policies, and only its `global()` reasons come from the record.

**Feed tables.** The managed `okm_changes`, `okm_cursors`, `okm_feed_floor`, and `okm_feed_leases` objects took the provenance of the first fed table listed, and the hash covers provenance. Their provenance is now the feed's own, so the order of `tables` no longer changes `catalogHash`. The hash changes once for every schema with `watch.feed`.
