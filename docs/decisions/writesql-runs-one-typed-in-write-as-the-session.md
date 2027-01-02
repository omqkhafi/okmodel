# writesql-runs-one-typed-in-write-as-the-session — writeSql() runs one typed-in write as the session

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

An admin console runs SQL an operator types. `readSql()` reads, on a read-only client. A write had no path that keeps the session: plain SQL on the application login has no tenant, so it changes 0 rows with no error, and `raw(trusted(...))` on a tenant table is OKM1702. `writeSql(text, { reason, preview, limit, expect })` is that path. No third method takes either: a read cannot change a row by mistake, and a write is asked for by name.

- `connect({ writeSql: true })` is the opt-in, and a read-only client refuses it. The call is a lazy chunk.
- The reason goes where the reason of `trusted()` goes, so `hatches.trusted`, a guard, a safety rule, and the write observer treat both the same.
- Under `rlsTenancy` it runs on `for()` alone, where the database holds the tenant. Under a column or composite tenancy the client cannot filter a text, so it runs on `unscoped(reason)` alone, and a table declared `unscoped: false` closes it for the schema, because the text is not read for table names.
- One unit on the primary: `begin`, the prelude of every scoped unit, the statement, `set constraints all immediate`, the check of the session, then `commit`, or `rollback` for a preview and an error. A preview so reports a deferred constraint. It does not run inside `tx()`.
- The text is the body of a CTE in a statement with a bound parameter. The parameter forces the extended protocol, so a second command is refused at parse, and PostgreSQL takes nothing in a CTE but a read or a write. The outer select gives the full count, the capped rows, and the names, also for no rows, in one run. A write in a CTE runs to its end whatever the outer `limit` is.
- Before SQL, `readWrite` cuts the text with `sqlTokens`, which follows PostgreSQL's lexer, and refuses what the CTE would let through: a read, a `WITH` that writes, a text that closes the group, a parameter. It also finds the statement's own `RETURNING`. The unit sets `standard_conforming_strings` on, so the server reads a backslash as the scan did.
- `MERGE` needs its `RETURNING` in a CTE, so PostgreSQL 17. An older server is refused with a clear text.
- The text cannot change who it runs as. Inside one statement, `set_config` in a materialized CTE writes the rows of another tenant, and `query_to_xml` can drop the role. So a call of `set_config`, in any spelling, and of a function that runs a text is refused before SQL. Before the end, `current_user`, `session_user`, and every setting the prelude set are compared with what it sent, and a difference rolls back. The second rule also catches a function of the application that leaves a session value changed.
- Every refusal of the text is OKM1714 and says that nothing was changed. A database error keeps its SQLSTATE.
- The data can change between a preview and the commit, and `affected` is known only after it. `expect` is the count the caller saw. It is compared in the unit, after the check of the session and before `commit`, with the full count, and another count rolls back: OKM1714 with reason `expect`, and both counts in `fields()`, as strings like every field. It is not taken with `preview: true`, which is what gives the count. The name is that of `.expect(n)` on a table write, which outside `tx()` throws after the commit; this one rolls back. An equal count does not prove that the rows are the same, since one may leave and another join.

This is a guard against a mistake and an easy way around, for a trusted operator. It is not a sandbox: a function the application installed can do what its author wrote. Under a signed session the context of another tenant cannot be forged at all.

Rejected: parsing the statement in the client, which would copy PostgreSQL's grammar; `dryRun` through `EXPLAIN`, which runs no trigger and no constraint; a `writeSql` that takes a read too, which makes a mistake one keystroke away; `expect` as a check of the same rows, because only PostgreSQL 18 returns the old row version, and ids or timestamps a statement generates differ between two runs; a transaction held open while the operator reads the preview, which keeps the rows locked.
