# a-commit-and-the-release-are-one-message — A commit and the release are one message

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`tx()` ended with `COMMIT`, a wait for the answer, and then the release of the reserved connection, which `decision:a-reserved-release-is-one-message` already made one message. On a one-statement transaction that is `BEGIN`, the statement, `COMMIT`, and the release: four messages and four round trips. `COMMIT` and the release are now one parameterless simple-query message on Bun.sql, node-postgres, and postgres.js: `COMMIT; RESET ALL; SELECT set_config('search_path', '<path>', false); SELECT pg_advisory_unlock_all()`, with the middle statement only for a client that has a startup path. A one-statement `tx()` is three messages.

The cleanup is not skipped and not weakened. A transaction can run `raw()` and user SQL, so it can `SET`, `set_config(..., false)`, take a session advisory lock, or set a session `statement_timeout`; the runtime cannot know that no call did. The same statements run, in the same order, as the release ran before.

How it stays safe:

- `ROLLBACK` is never joined. A rollback, an aborted `tx()`, a timed-out `tx()`, and a failure of the callback still send `ROLLBACK` on its own and then the release, as before.
- A `COMMIT` the server refuses (a deferred foreign key, a serialization failure) stops the simple-query message at `COMMIT`. The statements after it never ran, so the adapter does not mark the session as cleared, and the `release()` that follows runs the cleanup. The call fails with the same code and kind as before; `OKM1401` mapping is unchanged.
- The adapter marks the session as cleared only when the whole message succeeded, so a success does not run the cleanup a second time.
- The joined commit is offered through a non-enumerable property under `Symbol.for("okmodel.commit.reset")` on the reserved connection. `DriverConnection` is unchanged, so no public type changes. A connection that does not carry it, such as a spread-copy wrapper or a driver outside this repository, gets `COMMIT` and the release, as before. The property is configurable so that a `Proxy` wrapper can return its own value: a non-configurable one made `Reflect.get` throw on such a wrapper, which `tests/reserved-release-pg.test.ts` found with its role-counting wrapper.

One thing differs from `D288`, which says a failed reset after a successful `COMMIT` does not fail the call. In one message the client cannot tell which statement failed when the connection dies after `COMMIT` ran and before the answer arrived. It reports the same `outcome_unknown` it reports for a connection lost during a bare `COMMIT`, which is true: the client does not know. The server keeps the commit. The failure it cannot hide is a connection that dies there; `RESET ALL`, the path restore, and the advisory unlock do not fail on a live connection.

`batch()` still sends `COMMIT` on its own, and so does the Neon adapter. `batch()` commits inside the adapter's own statement loop, which has no hook for the runtime's `commit()`; joining it is a separate change with its own proofs.

Proved on real PostgreSQL 15, 16, 18, and 19 in `tests/commit-cleanup-pg.test.ts`, for each driver: a transaction that runs `set_config('app.leak', ..., false)`, a session `statement_timeout`, and `pg_advisory_lock` leaves no setting, no lock, and the client's own `search_path` for the next caller, after a commit, after a rollback, and after a commit the server refuses. The tests read the connection they just used (`max: 1`), so the next caller is the same backend. The wire is read through a counting relay in `tests/reserved-release-pg.test.ts` and `tests/commit-cleanup-pg.test.ts`.

Server log (`log_statement = 'all'`, `packages/bench/src/server-log.ts`, PostgreSQL 18, one entry per message the server ran) for a `tx()` holding one statement: 5 messages before `decision:a-reserved-release-is-one-message`, 4 after it, 3 now, on every driver. A call outside a transaction is 1.

No public type, error code, or error kind changes. No catalog hash change.
