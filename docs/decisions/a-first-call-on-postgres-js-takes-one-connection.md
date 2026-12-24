# a-first-call-on-postgres-js-takes-one-connection — A first call on postgres.js takes one connection

- **Status:** accepted
- **Area:** adapters
- **Supersedes:** none

---

**The promise.** The first call of a client that `connect()` opened on postgres.js takes one connection and waits no extra round trip, for a plain table, an enum column, a composite column, and inside `tx()`. It is not a promise that no `pg_type` query is sent: one is.

Two loads of `pg_type` broke it, each over a second connection that the call waited for.

1. **The parameter.** The adapter types every parameter of an unnamed statement as `unknown` (OID 705) so the statement is one round trip (`decision:hidden-round-trips-are-counted-and-tested`). postgres.js had no serializer for 705, so it loaded the list before the first such statement. `WIRE_TYPES` in `src/adapters/pg/postgresjs.ts` has an identity entry for it.
2. **The result column.** For a column of a type it does not know (an OID of 16384 or more: an enum, a composite, an extension type), postgres.js loads the list when the row description arrives, and the connection that carries the result waits. `connect()` in `src/runtime/pg/postgresjs.ts` sets `eager_types: true`, so the list is asked for on the first connection, in one write with its first statement.

This replaces the part "The type list loads once per pool" of `decision:hidden-round-trips-are-counted-and-tested`: the list now loads with the first statement of the pool, once.

**`open()` does not set `eager_types`.** postgres.js 4.2.0 and 4.3.0 have a defect: a connection that meets an unknown type while the eager query is unanswered pauses, and the end of that query does not resume it, so the call never answers. With the option set, a first `open()` statement that took or returned an enum array hung. Every pool that `connect()` opens runs a statement of ours first, with built-in result types only: the server check, or the probe of a topology endpoint. No statement of the caller's reaches the pool before that one is answered, and the type query is answered ahead of it. So `connect(pool)` with a pool from `open()` does not get the option either.

`eager_types` and `fetch_types` in the caller's `driver` win. `driver: { eager_types: true }` on `open()` meets the defect above.

**Cost.** One query per pool: 196 bytes sent, and 541 bytes received and 0.06 ms of server execution with 5 enum types, 80,343 bytes and 0.89 ms with 2,000 (Postgres 18, one machine). It returns every domain and every array type of OID 16384 or more, so a table's row type counts too. A client that only counts, or reads only built-in types, pays it where it did not before.

**Refusals.** A role that may not `select` from `pg_type` gets `42501` for the query. postgres.js then treats the list as loaded and does not ask again. The statement behind it is not affected. A PgBouncer in transaction mode takes the query as a transaction of its own.

`driver.types` from the caller is merged with the wire entries, where it used to replace all of them. postgres.js registers entries in order, so a wire entry wins an OID that both name. The wire keys start with `okm`, so a caller's `date` or `json` entry keeps its other OIDs.

**Not covered.** A first statement on a pool from `open()` whose result has an unknown type still dials a second connection for the list.

`tests/postgresjs-first-call-pg.test.ts` holds the connections and round trips of the first calls, the pooler, the restricted role, a replica read, and the two enum array statements on `open()`.
