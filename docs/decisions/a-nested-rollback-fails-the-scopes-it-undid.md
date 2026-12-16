# a-nested-rollback-fails-the-scopes-it-undid — A nested rollback fails the scopes it undid

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A transaction has one connection. A statement an enclosing scope sends between `SAVEPOINT` and `ROLLBACK TO SAVEPOINT` is inside that savepoint and is undone with it. `Promise.all([insertLines(tx), tx.tx(async (t) => { await t.items.insert(r); throw err; }).catch(report)])` resolved, and the three outer inserts were gone: 63 of 150 rows lost on postgres.js, 100 of 150 on node-postgres, Bun.sql, and PGlite, in 50 of 50 runs. This is the same on v0.12.0, so it is not a regression of #893.

Three ways were weighed. Ali chose the first.

- **Detect (chosen).** Everything runs as before, the runtime knows which scope each statement comes from, and a rollback that undid another scope's statements fails that scope.
- **Refuse.** Refusing a statement of the enclosing client while a nested `tx()` is open breaks four patterns that work today: a nested callback that reads and writes with the outer client and commits, a `tx.tx()` opened with the outer client inside a nested callback, an outer `stream()` beside an open nested scope, and `afterCommit`.
- **Queue.** Holding the enclosing client's statements until the nested scope ends hangs when a nested callback uses the outer client, and forever on Bun.sql and PGlite, which have no signal to cancel a waiting statement.

What was chosen.

- A statement keeps the scope of the client it was issued on. A nested scope's pool calls the entry of the pool under it with its gate as the first argument, so the scope passes down in the same synchronous call through the nested pools. A wrapper above a scope (tenant, session settings) reserves from that scope's pool and keeps its scope. The transaction's facade calls `Frame.touch(scope)` for every statement.
- A savepoint is on `Frame.open` from the moment `SAVEPOINT` is sent until its `RELEASE` or `ROLLBACK TO` is sent. `touch` records, on each open savepoint the statement's scope is not part of, that scope in `Gate.outside`.
- `ROLLBACK TO SAVEPOINT` calls `Frame.rollback` before it is sent. Every recorded scope fails, or its nearest scope whose `tx()` has not settled does, when it has already ended. So does every savepoint opened after the rolled-back one that is not under it, because the rollback destroys it. A failed scope has `broken` set. Its `tx()` rejects with the error at the end of its callback (`settleScope`), the statements it issues from then on are refused with it, and the scope rolls back (the outermost transaction rolls back when the failure reaches it) instead of committing part of its work. A scope that is already rolling back is left alone.
- `RELEASE SAVEPOINT` of an older savepoint also releases the ones opened after it. Those scopes are `merged`: they send no `RELEASE` of their own, and when one fails it fails its parent, because its writes cannot be undone any more. The failure the scope had is the one the parent rejects with.
- Before `SAVEPOINT` is sent, the savepoint waits until the statements already handed to the driver have finished (`Frame.quiet`), raced with the transaction's stop, so none reaches the wire behind it. Code that awaits each call has nothing in flight and does not wait.
- The new error is OKM1956 (kind `invalid`, category `input`, never retried): "A nested tx() rolled back while statements from its enclosing transaction ran beside it. Those statements ran inside the nested savepoint and were undone with it, so this transaction was rolled back instead of committing part of its work." Its fix is to await the nested `tx()` before using the enclosing client, or to issue the statement on the client the nested callback received. The public API has no new option.

A read counts like a write, because a statement's text does not say whether it changes anything. An enclosing client that only reads beside a nested `tx()` that rolls back therefore also fails with OKM1956. The statements the enclosing client ran lost nothing in that case, but the code is racing the nested scope, and the same code with a write is the case the error exists for.

Proved on postgres.js, node-postgres, Bun.sql, and PGlite in `tests/tx-nested-rollback-pg.test.ts`: the `Promise.all` case rejects with OKM1956 and stores nothing in 25 of 25 runs; the same case with a nested scope that succeeds keeps every row; a nested callback that uses the outer client commits, or rejects when it throws; a sequential outer, nested, outer, failing nested, outer keeps the right rows with no new error; a helper that opens its own nested `tx()` and is called three times in `Promise.all` with one failing never hangs and never commits part of the work; `tx.tx()` opened with the outer client inside a nested callback, an outer `stream()`, and `afterCommit` beside an open nested scope work; an abort signal cancels on time; a released sibling's failure fails its parent; and a later sibling is failed with the one that rolls back.
