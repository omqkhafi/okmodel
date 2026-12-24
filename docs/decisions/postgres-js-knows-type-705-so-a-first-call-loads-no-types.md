# postgres-js-knows-type-705-so-a-first-call-loads-no-types — postgres.js knows type 705, so a first call loads no types

- **Status:** accepted
- **Area:** adapters
- **Supersedes:** none

---

The adapter types every parameter of an unnamed statement as `unknown` (OID 705) so the statement is one round trip (`decision:hidden-round-trips-are-counted-and-tested`). postgres.js had no serializer for 705, so before the first such statement of a pool it loaded `pg_type`, and the pool opened a second connection while the statement waited. That cost one round trip and a connection that the pool then held. The wire counts did not show it, because they count warm calls.

`WIRE_TYPES` in `src/adapters/pg/postgresjs.ts` now has an identity entry for 705. A first `find` or `insert` is one round trip on one connection. This replaces the part "The type list loads once per pool" of `decision:hidden-round-trips-are-counted-and-tested`: a statement whose parameters are all text or null no longer loads the list.

`driver.types` from the caller is merged with the wire entries, where it used to replace all of them. postgres.js registers entries in order, so a wire entry wins an OID that both name. The wire keys start with `okm`, so a caller's `date` or `json` entry keeps its other OIDs.

The driver still loads the list when it needs it: for a described statement whose parameter is a type it does not know, such as a JavaScript array for an enum array, and for a result column of such a type. `fetch_types: false` would stop both and change how values are written, so it is not set.

**Known limit.** A result column with an OID of 16384 or more (an enum, a composite, an extension type) makes postgres.js load the list when the row description arrives. The connection that carries the result waits, so the driver dials a second one for the query and closes it after. On a 20 ms round trip a first `find` of a row with an enum column took 114 ms, against 45 ms before this change, when the list had already been loaded for the parameter. It happens once per pool. A first `tx()` on such a table took 158 ms before and after, and so does a statement with no parameter. `driver: { eager_types: true }` loads the list behind the first statement on the same connection (23 ms in the same setup), at the price of a `pg_type` query on every pool; the adapter does not set it.

`tests/postgresjs-first-call-pg.test.ts` holds the connections, the round trips, and the absence of the `pg_type` query for a first `find`, `insert`, `count`, and `tx()`, with and without a caller's types.
