# raw-statements-run-named-under-named-on-bun — Raw statements run named under named() on Bun

- **Status:** accepted
- **Area:** adapters, runtime, dialects
- **Supersedes:** none

---

Amends `decision:named-statements-on-bun-sql-for-proven-statements` (result columns are no longer proven, and a changed result type no longer demotes a shape or fails a write) and `decision:a-raw-fragment-can-opt-into-named-statements` (a class raw is named too).

**Decision.** Under `prepared: named()` on Bun.sql, every class raw and typed raw statement that has parameters runs on the named client outside `tx()`. There is no new API, and nothing changes without `named()`. A typed call no longer needs its result columns to be types Bun reads as text.

**Result cells.** Bun.sql reads `bool`, `bytea`, `int4`, `float4`, `float8`, `time`, `timestamp`, `timestamptz`, `numeric`, `int4[]`, and `float4[]` in binary on a named statement. `src/adapters/pg/bun-binary.ts` turns each of those cells into the text Postgres would have sent, keyed by the result column's OID, so a domain is covered by its base type. It loads only with the named module. Floats are the shortest digits that read back, strictly inside the rounding interval, fixed for exponents from -4 to below 15 (`float8`) or 6 (`float4`), as the server prints. `tests/bunsql-named-oids-pg.test.ts` runs every built-in base, range, and multirange type and its array, and fails when a type Bun reads in binary is not one the module converts. `tests/bun-binary-fuzz-pg.test.ts` compares 10,000 seeded values per type, with the edge cases, against the server's text.

**What the text assumes.** The server's default output settings: `DateStyle` ISO, `bytea_output` hex, `extra_float_digits` 1 or more. A `timestamptz` is written at `+00` whatever the session's `TimeZone` is. The date codecs read it as the same instant, including BC instants, which the `iso` mode now moves to UTC like any other (`2026-…Z BC`; before, they came back as sent). A class raw field that is not a column of the table receives driver text, so in a session zone that is not UTC such a `timestamptz` reads `+00` on a named pool and the zone's offset on a default pool.

**Parameters.** Bun encodes a string bound to a `json` or `jsonb` parameter a second time on a named statement, even behind `$n::jsonb`, and stores a JSON string. A raw statement with such a parameter, or a domain over one, stays unnamed (`parameter-type`). Arrays of json are not affected. Typed raw takes its parameter types from the lock, where a domain is already its base type. Class raw has no types, so the adapter asks the server: the first call runs unnamed (`first-call`), and after it succeeds one simple query on the unnamed client prepares the text, reads `pg_prepared_statements.parameter_types` with domains resolved, and deallocates. Only a success is followed by that query, because a text that ran with parameters is one statement, so the query cannot execute a second one. Calls made while it runs are `describing`. A query the server refuses is `describe-failed`, and the text stays unnamed. A recycle of the named client (a migration in the same process) asks again.

**Budget.** Raw shapes take at most 128 of the pool's 512 (`raw-cap` past it), so text built from data cannot push typed calls to `cap`.

**Removed.** The `column-type` and `result-type` reasons, the check of each result's column OIDs against the plan, the demotion that followed, and the OKM1120 for a write whose result columns changed. The server still refuses a cached statement whose result type changed (`0A000`), and `0A000`, `cache lookup failed for type`, `08P01`, a closed socket, the pooler probe, and the breaker behave as before. A write whose reply is lost is OKM1402 and is not run again.

**Not covered.** A column changed from `text` to `json` or `jsonb` by another process, under a running client, after a raw statement that binds it with no cast was described: a connection that prepares the statement afterwards reads the parameter as json and Bun stores a JSON string. A typed raw lock older than the column has the same gap. A recycle or a restart clears it.
