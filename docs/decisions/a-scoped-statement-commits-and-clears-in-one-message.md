# a-scoped-statement-commits-and-clears-in-one-message — A scoped statement commits and clears in one message

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`decision:a-commit-and-the-release-are-one-message` joined `COMMIT` and the release for `tx()` only. A scoped call (`rlsTenancy`, `sessionSettings`, a replica read under either) still sent `commit`, waited, and then the release cleared the connection in a second trip. A scoped find was `BEGIN READ ONLY`, `set_config`, the statement, `commit`, the release: 5 round trips against 1 for a plain find.

Every path that holds a connection and commits now does it through one function, `commitAndClear` in `src/runtime/commit-clear.ts`, which `tx()` calls too. It calls the connection's `Symbol.for("okmodel.commit.reset")` function when it has one and sends `COMMIT` when it has not. The paths are the read-only unit and the held stream in `src/runtime/tenancy/scope-pool.ts`, the role-check unit in `src/runtime/tenancy/rls.ts`, and the replica read-only unit and stream in `src/runtime/topology.ts`. The rules are those of the earlier decision and are not repeated in code:

- `ROLLBACK` is never joined. Every failure still sends `rollback` on its own and the release clears.
- A `COMMIT` the server refuses stops the message. The adapter marks the session clear only when the whole message succeeded, so the release clears after a refused commit and does not clear twice after a joined one.
- A connection without the symbol (a test wrapper, PGlite) gets `COMMIT` and a clearing release, as before. PGlite keeps one statement per query.
- No public type, option, error code, or error kind changes.

A scoped write is not a connection the runtime holds. It is `pool.batch([set_config, statement])`, and the earlier decision left `batch()` out ("joining it is a separate change with its own proofs"). That is this change: `runAtomicBatch` takes an optional joined commit, and the postgres.js, node-postgres, and Bun.sql adapters pass the text and the clear callback they already hold for `joinCommit`. A batch inside an open transaction is a savepoint and never joins. Only a batch that owns its connection joins the release: the pool-level `batch()` checks one out, runs the batch, and releases it, while a `batch()` on a connection `reserve()` returned sends a plain `COMMIT` and leaves the session to the caller until release. The effect is wider than the scoped call: a plain `db.batch()` outside a transaction also commits and clears in one message. Neon keeps `COMMIT` on its own.

Round trips, from a counting relay (`tests/wire-counts-pg.test.ts`, `tests/scoped-commit-clear-pg.test.ts`), the same on postgres.js, node-postgres, and Bun.sql, simple and named:

| call | before | after |
| --- | --- | --- |
| scoped find | 5 | 4 |
| scoped update (`batch`) | 5 | 4 |
| scoped typed `.stream()` (keyset batches) | 5 | 4 |
| pool stream under a scope (one fetch with rows, one empty) | 8 | 7 |
| scoped replica read | 5 | 4 |
| two-statement `db.batch()`, unscoped | 5 | 4 |

Out of scope and unchanged: folding `BEGIN` with `set_config` or the statement, pipelining, and `batch()` as one flight. Those are the remaining trips of a scoped call.

Proved on real PostgreSQL 17 on postgres.js, node-postgres, Bun.sql, and PGlite: a failure at the statement, in a write that fails at its statement, at `set_config`, and at `COMMIT` (a deferred foreign key), in a stream that fails on its first fetch, and in one the caller abandons, each leave the next user of the connection with no setting, no open transaction, no advisory lock, and the client's startup `search_path`. A timeout and an abort in the statement do the same where the driver can cancel (Bun.sql and PGlite refuse the option). Two tenants interleaved on a pool of one for 1,000 rounds see no foreign row. Through a PgBouncer in transaction mode with one server connection, two scopes alternating read, write, and stream clear each other's session state. The `set_config` and `COMMIT` positions take no `timeout` or `signal` of their own, so those two combinations are not reachable.
