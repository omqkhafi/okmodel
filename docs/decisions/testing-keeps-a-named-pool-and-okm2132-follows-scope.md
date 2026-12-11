# testing-keeps-a-named-pool-and-okm2132-follows-scope — testing keeps a named pool and OKM2132 follows scope

- **Status:** superseded by one-spelling-per-runtime-and-client-idea
- **Area:** tooling
- **Supersedes:** none

---

Two fixes from a trial of main, and one plan that already matches its decision.

**A pool opened with `named()` stays named under `testing()`.** `record()` builds a new pool object and logs each statement before it forwards `execute`. Bun.sql stores the named-statement feature on `Symbol.for("okm.statements")` when the pool is opened with `prepared: named()`. The new object dropped that symbol, so the client `testing()` builds read no feature, stayed unnamed, and said nothing. postgres.js and node-postgres close over the flag inside `open()`, so those pools were already named. The wrapper copies the pool's symbol properties. The log is still written first and the options are still forwarded, so `expectQueries` counts the typed read. On postgres.js and node-postgres, `pg_prepared_statements` for that session gains one row after `one()`. On Bun.sql the named calls run on the named client: `db.statements()` reports `mode: "named"` and `routed.named` increases. The caller's `pg_prepared_statements` stays empty, because that view is session-local and the named client is another session. A pool opened without `prepared` is unchanged, including PGlite, which has no named protocol.

`testing()` takes `driver`, `seed`, and `migrate`. A `prepared` key on that call does not reach a pool that is already open. Changing the protocol after `open()` would mean changing the adapters, which close over the flag. No existing code names that key. OKM1950 is the removed `"named"` string. OKM1120 is an unknown key of a write or a read. No new code.

**OKM2132 follows the table's declared scope.** The hint is for a tenant table. `decision:messages-and-cli-output-say-what-happened-and-what-to-do` says a tenant table is a table with the tenant key column, not `global()`. The rule treated a column whose field name matched the tenancy key as that key, so `okm check` hinted a `global()` table that declared such a column. The catalog does not record the scope. `rules()` does: a global table contributes a line that starts with `global `. The rule skips that table. A tenant table with no index that starts with the key is still hinted. The hint text is unchanged. `okm generate` does not print it.

**Adding a column with a volatile default already plans as contract.** On PostgreSQL 17, a populated table and `gen_random_uuid()`, `random()`, or `clock_timestamp()` produce class `contract`: add the column nullable, set the default, backfill, add the check not valid, validate it, `set-not-null` in class contract, then `drop-not-null-check` in class expand. That is the manual plan. `now()` and a literal default stay one `add column ... not null default ...` in class expand. `nextval` of a sequence the catalog does not declare is OKM2122 before a plan. No plan hash and no golden moves. The sentence that the last step is `set-not-null` names the step that puts the plan in class contract. The drop after it is the same step the manual plan prints.

Proved in `tests/testing-named.test.ts`, `tests/testing-named-pg.test.ts`, and `tests/schema-rules.test.ts`. The named tests ran on PostgreSQL 15, 16, 17, 18, and 19 with postgres.js, node-postgres, and Bun 1.4.4, and the plain case on PGlite.
