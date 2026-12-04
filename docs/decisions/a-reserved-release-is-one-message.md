# a-reserved-release-is-one-message — A reserved release is one message

- **Status:** accepted
- **Area:** adapters
- **Supersedes:** none

---

Releasing a reserved connection (`tx()`, `batch()`, `db.with()`, `reserve()`, a stream) sent two messages: `RESET ALL` with the restore of the startup `search_path`, then `SELECT pg_advisory_unlock_all()`. Counted on the wire with a relay that parses both streams, a one-statement `tx()` made 5 round trips on Bun.sql and node-postgres and 6 on postgres.js, against 3 for the driver's own `begin`. A call under `rlsTenancy` made 6, 6, and 8. The release was two of those trips and its unlock statement waited for the reset to answer.

The release is now one simple-query message: `RESET ALL; SELECT set_config('search_path', '<path>', false); SELECT pg_advisory_unlock_all()`, with the middle statement only for a client that has a startup path, as in `decision:the-runtime-search-path-is-restored-on-a-reserved-release`. The same three statements run in the same order, in one implicit transaction, so a pooler that tracks the path still sees only the final value. A failure rolls back and sends the same message once more, as before. node-postgres, Bun.sql, Neon, and postgres.js use it; PGlite takes one statement per query and still gets them one at a time (`resetSession(..., joined)`). `RESET ALL` is kept for the reason that decision gives.

Measured with `packages/bench/src/hot-path.ts` against PostgreSQL 16, Bun 1.4.4, median of 3 interleaved rounds of 10 runs of 2,000 operations, a transaction holding one `one`, through the client: Bun.sql 0.660 to 0.511 ms, node-postgres 0.624 to 0.496 ms, postgres.js 0.762 to 0.640 ms. The raw driver, the control, did not move. Round trips fell by one on every driver and every path, with `rlsTenancy` included. Nothing else changed: a single statement outside a transaction makes the same trips, and its client cost with no wire is 1.9 to 6.9 microseconds (`packages/bench/src/client-cost.ts`).

Three things were measured and left alone. BEGIN cannot ride with the first statement: the statements carry parameters, which need the extended protocol and one statement per message, and neither node-postgres nor Bun.sql pipelines on one connection; postgres.js can, but `tx()` does not know its first statement when it begins. COMMIT cannot ride with the last statement for the same reason; it rides with the release, see `decision:a-commit-and-the-release-are-one-message`. The tenant `set_config` stays its own statement: folding it into the first statement would change that statement's text, its fingerprint, and what `inspect()` returns. postgres.js makes two trips for any parameterised statement on the unnamed protocol (`describeFirst`), raw or through the adapter; `prepared: "named"` avoids that on a direct connection and is not for a transaction-mode pooler.

No public type, error code, or error kind changes. No catalog hash change.
