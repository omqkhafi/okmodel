# a-scoped-read-is-one-round-trip — A scoped read is one round trip

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`decision:a-scoped-statement-commits-and-clears-in-one-message` left a scoped read at 4 round trips: `begin read only`, `set_config`, the statement, and the joined commit. It named pipelining as out of scope. On a network with a 3 ms round trip those trips are most of the call.

A read unit (row-level security, `sessionSettings`, a session role, a `readOnly` client, a replica read under any of them, and `readSql()`) now goes through `readUnit` in `src/runtime/commit-clear.ts`. A reserved connection that carries `Symbol.for("okmodel.unit")` sends the whole unit under **one `Sync`** and waits once.

One `Sync` is the safety rule, not a detail. After an error the server discards every message up to the `Sync`. So a refused prelude skips the statement, and a failed `begin` skips everything, including statements that would otherwise run in autocommit with no role and no tenant. Sending each statement with its own `Sync` (node-postgres `pipeline` mode, `Promise.all` on postgres.js) does not give that: a failed `begin` would leave the statements behind it outside a transaction.

`COMMIT`, `RESET ALL`, the `search_path` restore, and `pg_advisory_unlock_all()` follow as statements of their own in the same unit. No multi-statement message is used. A failure skips them, the caller sends `rollback` on its own, and the release clears, as before. The error is the failing statement's, so a refused `set_config('role', …)` is still `OKM1923`.

| driver | path | why |
| --- | --- | --- |
| postgres.js | one round trip | `sql.batch` ends with one `Sync` |
| node-postgres | one round trip | a `submit` object writes the messages (`pg-unit.ts`), on every supported `pg` |
| Neon over WebSocket | one round trip | the same object |
| Bun.sql | awaited, 4 | Bun.sql sends an unnamed or a simple statement only after the answer to the one before, and has no single-`Sync` call |
| PGlite | awaited | in process, so there is no round trip to save |
| Neon over HTTP | unchanged | the batch is already one request |

`pg.native` and a `pg` client opened with `pipeline: true` also await each statement.

Consequences:

- A pool with `prepared: named()` sends the statements of a read unit unnamed. The server parses them each time, and `statements()` does not count them.
- A deadline or an abort now covers the whole unit, not only the statement.
- `.stream()` cursors, `tx()`, and writes are unchanged.

Proved on real PostgreSQL in `tests/read-unit-pg.test.ts`, per driver and behind PgBouncer in transaction mode, and counted in `tests/fixtures/wire-counts.json`.
