# a-cached-plan-is-keyed-by-the-whole-include-tree — A cached plan is keyed by the whole include tree

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

The plan cache keys a read by the marks the planner writes, so any statement text that depends on caller input needs a mark. A to-many include wrote none for its `select`, a nested include wrote none for its columns or its own includes, and the SQL for an include stopped at two levels while the validator walked every level. On v0.12.0 a cached plan answered a read whose include asked for other fields (10 of 13 fixed cases, on postgres.js, node-postgres, Bun.sql and PGlite), and an include three or more levels deep came back without its third level and with no error.

Every include now writes its relation, its kind, each selected column in order, the key it adds to find a to-one row, and then each nested include, recursively and for to-one and to-many alike, between `\u0001` and `\u0002`. The join side is written the same way, one block per include, so a `where`, an `orderBy` or a `limit` belongs to the include that wrote it and cannot move to its sibling. Names are written as JSON strings, which escape every control character, and a SQL identifier cannot hold one (OKM1122), so nothing else in the key can pass for a delimiter, and two different trees cannot give one key. Reads with no include keep their keys, so their fingerprints do not change. Reads with an include get new fingerprints, because two statements no longer share one.

The SQL recurses to any depth: the aggregate of a to-many writes the aggregates of the includes under it, and a to-one subquery exposes the columns of the to-one includes under it under names that carry the path. Decoding recurses over the same description. There is no depth cap. A to-many include still needs a `limit` at every depth (OKM1105). A large list at depth three or more costs more than a second query, and the include page says so.

A morph under another include is OKM1120 for a to-one parent as it already was for a to-many parent. A to-one parent used to run the morph's join and drop it from the result with no error. No other code and no new option changed.

The audit of every place that writes SQL from caller input found two more gaps, both fixed with a mark: `count({ distinct })` did not mark which columns it counts, and a window `sum` (`runningTotal`) did not mark its column. Varying one thing at a time in the other places found no further gap: `computed`, `aggregate`, `page` and its cursor, `distinct on`, `orderBy` on a relation, row locks, morph, presets, the archive view, the tenant scope, `search`, and dotted paths. `tests/plan-key-statement.test.ts` keeps this as a check: reads that differ in one thing each run on clients of their own, and no fingerprint may name two statements.
