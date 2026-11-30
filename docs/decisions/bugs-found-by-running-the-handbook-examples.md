# bugs-found-by-running-the-handbook-examples — Bugs found by running the handbook examples

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Running a program under every handbook feature found eleven bugs. Each is fixed at its cause and has a test that failed on `main` first.

- A tenant key of type `int` or `bigint` is encoded from the tenancy's own wire value, once, in the predicate. The planner no longer passes the column codec to `ColumnTenancy.predicate`.
- A policy `using` or `check` may be an `Expr` wherever a where object is accepted.
- A table with `rls` and no policies keeps its flags on the table. Introspection reads them, comparison leaves them to the toggle steps, and `okm pull` writes `rls: true` or `{ enable, force }`.
- Tooling seals held generated expressions when it loads the schema, so `migrate apply`, `export`, and `describe` hash a printed catalog. A `CASE` the server prints across lines is flattened in a default or generated expression. `concat` and `range` print through the expression printer, which is immutable.
- The stored catalog parser accepts `type` as a grant object, so a grant on an enum, domain, composite, or range applies.
- The plan creates views and materialized views in one dependency order, the scratch seal creates and drops them in that order, and `okm pull` lists a view's view sources in `tables` and writes each view after the ones it reads.
- `.default(null)` on a nullable column stores no default. A snapshot that kept `default NULL` compares equal to it.
- A composite array has no per-element CHECK, because a CHECK cannot hold a subquery. A nested composite and an array field round trip through `pull`, and a SQL NULL composite reads as `null`.
- `delete` takes `returning` as `update` does: `{ count }`, every row for `true`, the named fields for a list.
- A name that is a column and a relation is the relation for `has`, `none`, or `every`, and the column for any other value, in `find` as in `filters().parse`.
- A foreign key is created after the unique constraint it references, matched by column set, so a tenancy-widened unique is found.

**Breaking.** `delete(..., { returning: true })` was OKM1120 and now returns rows. The `delete` signature has overloads. `ColumnTenancy.predicate` no longer takes `encode`. The catalog hash of a schema that calls `.default(null)` changes, and no migration step follows from it.
