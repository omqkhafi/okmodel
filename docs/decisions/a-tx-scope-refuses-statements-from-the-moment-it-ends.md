# a-tx-scope-refuses-statements-from-the-moment-it-ends — A tx scope refuses statements from the moment it ends

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A write could survive a rolled-back transaction. When one branch of `Promise.all` rejected, `tx()` sent `ROLLBACK` while the other branch was still running, and that branch's next statement queued behind `ROLLBACK` on the same connection and ran in autocommit. The same hole sat behind `COMMIT`, and behind `ROLLBACK TO SAVEPOINT` for a nested `tx()`. The end marker (`frame.done`) was set after `ROLLBACK` or `COMMIT` had been awaited, and a nested `tx()` had no marker of its own, because depth above 0 used the pool facade of the outer scope.

What was chosen: every scope, the transaction and each nested `tx()`, has its own gate (`Gate` in `src/runtime/transaction.ts`).

- The gate closes the moment the callback's promise settles, and again at the top of the failure path, before `COMMIT`, `ROLLBACK`, `RELEASE SAVEPOINT`, or `ROLLBACK TO SAVEPOINT` is sent. A closed gate refuses `execute`, `batch`, `stream`, `notify`, `advisoryLock`, `afterCommit`, and a new nested `tx()` on that scope's client, with the refusal that was already there (kind `driver`, `The transaction has finished…`). Its fix gains one sentence: await every call before the callback returns.
- The library's own ending statements run on the connection and do not pass a gate.
- The transaction's gate guards the facade over the reserved connection, so every scope ends there. A nested scope's pool sits on the same facade, under the scope wrappers, behind its own gate. `bare()` stops at it, so a client derived from a nested scope's client (`with()`, `for()`) stays under that gate. Scope wrappers still reserve from one root, so one wrapper state serves every scope of a connection.
- The enclosing client keeps working while and after a nested scope ends. A client of an ended scope stays refused for good, also when its connection now serves another caller.

Statements in flight. A statement handed to the driver before the callback returned successfully is in the scope. `tx()` waits for it before `COMMIT` (or `RELEASE SAVEPOINT`) and rejects with its error if it failed, also for a batch, which is a savepoint of its own and does not abort the transaction. A nested `tx()` that its enclosing callback did not await is waited for the same way. A callback that threw waits for what is in flight before `ROLLBACK`, so the driver cannot write a statement after it. A stopped transaction (timeout, signal, idle) does not wait: it aborts them, or closes the connection, as before.

"In flight" is the pool, not the client. A client call (`tx.notes.insert(…)` not awaited) needs several turns of the microtask queue to plan and reach the driver. One that has not reached it when the callback returns finds the gate closed and is refused, with the new sentence in its fix. On v0.12.0 the same call ran behind `COMMIT` in its own transaction. No delay between 0 and 20 microtask turns, or 0 and 5 ms, got a statement into the pool of an ended scope.

`onLostCommit`, timeouts, abort, idle, `afterCommit` order, and the stop-gap discard of a stopped transaction behave as before. No option, key, or error kind is new. A callback that left a failing statement running now rejects the `tx()`; before, the failure was silent or raced with `COMMIT`.

Proved on postgres.js, node-postgres, Bun.sql, and PGlite (`tests/tx-ending-pg.test.ts`): the `Promise.all` case in 200 rounds with an application error and with a database error, a late statement after 27 delays for a callback that throws and one that returns, the nested sibling in 200 rounds, kept handles including one on a connection another caller holds, a client derived from an ended savepoint, and statements in flight at return that commit or fail. PGlite runs a statement to the end in one turn of the event loop, so the in-flight batch failure is proved on the three servers only.
