# close-ends-what-is-still-open-after-five-seconds — close() ends what is still open after five seconds

- **Status:** accepted
- **Area:** adapters, runtime
- **Supersedes:** none

---

`close()` on node-postgres was `pool.end()`, which waits for every checked-out client. A statement whose reply never arrives holds its client for good, so `close()` never returned. Neon waited the same way. Bun.sql returned after one second and left the statement pending and the socket open. postgres.js already bounded it, and the statement rejected with an unclassified `CONNECTION_DESTROYED`.

**One rule for every driver.** A statement in flight has five seconds. Then its connection is ended, and `close()` returns when the sockets have closed. Five seconds is what postgres.js, the driver most applications run, has always given `end({ timeout })` here, so a statement that finished during a postgres.js shutdown still does, and a platform's usual 10 to 30 second stop window holds it. One second, the old Bun.sql bound, would cut ordinary work that only that driver let go on.

**The client's own work has one second.** Every call waits for the startup check, so while it has not settled the pool holds nothing of the caller's and its grace is one second. The pool is still closed at once, not after that second: it refuses the check's next statement, and `connected` rejects with OKM1805 as decision:the-change-feed-and-close-tell-the-truth has it. The two Neon wrappers, which let a pending check finish, wait that second and then end the pool with no grace. A `watch` read or lease write gets the same second before the subscription stops waiting for it. The listen socket gets the same second on every driver, and `close()` resolves after it has closed.

**A handler shares the statement's five seconds.** `close()` waited for a running handler however long it took, and a handler awaiting a statement on a dead connection never returned, so the pool that would end the statement was never closed. A handler and the statements in flight now share one grace, counted from the call. At the end of it `close()` stops waiting for the handler and ends the pool: what the handler was waiting on rejects (a read OKM1805, a sent write OKM1402), and every later statement is OKM1805. Nothing is delivered after that. A feed batch stops before its next handler, so the cursor stays and the batch is delivered again, and a lease still held expires by itself. This amends decision:the-change-feed-and-close-tell-the-truth, which waits for a running handler. `stop()` from outside still does.

**What the statement gets.** The driver error carries SQLSTATE `08006`. A read is OKM1805, and its message says `close()` ended the connection, not that the call was never sent. A single write that had been sent is OKM1402, `outcome_unknown` (decision:a-lost-reply-on-a-single-write-is-outcome-unknown), because it may have happened.

**Limits.** A handler that `close()` left keeps running: nothing can stop a function. Over a pool the caller opened, its statements still run, because that pool is not closed. On Neon over WebSocket with a runtime whose `WebSocket` has no `terminate()`, such as Node's own, the socket of a dead peer is abandoned to the runtime's close timeout. On Neon over HTTP with a `connect({ signal })` or `timeout` client, a request sent after startup carries no abort signal and `close()` does not wait for it, as before.

`DriverPool.close()` in the contract takes no argument. The adapters take an optional grace in milliseconds, which only the client passes. A pool the caller opened is still theirs to close.
