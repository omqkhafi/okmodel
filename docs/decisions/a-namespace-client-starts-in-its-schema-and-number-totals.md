# a-namespace-client-starts-in-its-schema-and-number-totals — A namespace client starts in its schema and number totals stay safe

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`connect()` reads `.okm/namespace` before it opens a pool. A namespace other than `public`, with no `searchPath` from the caller, becomes `search_path` set to that quoted schema on every connection: the path `okm migrate apply` sets for it. A `searchPath` the caller passes is kept as written. `public` sends nothing, and its startup SQL is unchanged. The startup query of a non-public namespace also reads `current_setting('search_path')`, and the connection is refused with OKM1804 when its first schema is not the namespace. The setting is compared, not the schemas that exist, so a client may connect before `okm migrate apply` has created the schema. The check proves the connection it ran on. postgres.js, node-postgres, Bun.sql, and Neon over WebSocket send the path at connection start. PGlite sets it once for its one session. Neon over HTTP keeps no session and is refused with OKM1804 before it connects. A pool the caller opened must be opened with the path, or it is OKM1804. A transaction-mode pooler can share one server connection between clients with different paths, and PgBouncer 1.26 did not restore a client's path between transactions: one pooled database per namespace, with a connect query, is the safe layout. `okm call` opens its pool with the same path.

The `options` startup parameter of node-postgres and Neon WebSocket now escapes white space and backslashes, so `searchPath: "alpha, public"` works there.

A `sum`, `avg`, `runningTotal`, or computed total over an integer column that reads as a number is OKM1210 when the total is outside the safe integer range, the wording family of `max`. One decoder, `totalDecode`, replaces the three copies in aggregate, window, and computed. A string column keeps its exact text. A `numeric` column read as a number stays lossy, as its codec documents.

**Breaking.** A project with a non-public namespace that passed its own pool to `connect()` without the path is now OKM1804. A Neon HTTP client for such a catalog is refused. A total that was returned as a rounded number past 2^53 is refused.
