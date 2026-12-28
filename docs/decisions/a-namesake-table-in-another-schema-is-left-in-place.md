# a-namesake-table-in-another-schema-is-left-in-place — A namesake table in another schema is left in place

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A schema declares `c` with `namespace: "app"`, and the database also holds `public.c`. The planner looks a table up by its SQL name, so it took the two for one table: `check` and `push` stopped with OKM1023, and where `app.c` did not exist yet, `push` moved `public.c` into `app`, rows and all.

**Left in place.** A live table that the schema does not declare, with the name of a declared table in another schema, is not okm's. A comparison takes it out of the live catalog before planning, with its columns, indexes, constraints, triggers, policies, grants, and sequences, and every undeclared type, function, or extension only it uses. `check`, `push`, and `baseline` name it, and `pull` leaves it out. No plan drops it, so this differs from an undeclared table of any other name, which is drift that `push` removes. Reporting it as drift would have kept `check` failing with a drop as the only fix.

**A move is what okm declared.** A table is the one a `namespace` change moves only when okm declared it in the schema it is in, and the target has no table of that name. `apply`, `push`, `baseline`, and `resolve` write the declared tables to `okm_meta`, id `tables`, beside the tenancy row. A database with no ledger holds nothing okm declared. A ledger written before the row existed cannot say, and there the table still moves: a move keeps the rows, and refusing it would leave a declared table empty.

**Why not the schema in every planner lookup.** `schema()` holds one table of a name, so only a live catalog can hold two. Taking the namesake out where the database is read keeps one rule in one place.
