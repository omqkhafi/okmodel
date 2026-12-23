# close-ends-what-is-still-open-after-five-seconds — close() ends what is still open after five seconds

- **Status:** accepted
- **Area:** adapters, runtime
- **Supersedes:** none

---

`close()` on node-postgres was `pool.end()`, which waits for every checked-out client. A statement whose reply never arrives holds its client for good, so `close()` never returned. Neon waited the same way. Bun.sql returned after one second and left the statement pending and the socket open. postgres.js already bounded it, and the statement rejected with an unclassified `CONNECTION_DESTROYED`.

**One rule for every driver.** A statement in flight has five seconds. Then its connection is ended, and `close()` returns when the sockets have closed. Five seconds is what postgres.js, the driver most applications run, has always given `end({ timeout })` here, so a statement that finished during a postgres.js shutdown still does, and a platform's usual 10 to 30 second stop window holds it. One second, the old Bun.sql bound, would cut ordinary work that only that driver let go on.

**The client's own work has one second.** Every call waits for the startup check, so while it has not settled the pool holds nothing of the caller's: `close()` waits one second for it, then ends the pool with no grace. A `watch` read or lease write gets the same second before the subscription stops waiting for it. A handler of the caller's is waited for however long it takes, as before (decision:the-change-feed-and-close-tell-the-truth).

**What the statement gets.** The driver error carries SQLSTATE `08006`. A read is OKM1805, and its message says `close()` ended the connection, not that the call was never sent. A single write that had been sent is OKM1402, `outcome_unknown` (decision:a-lost-reply-on-a-single-write-is-outcome-unknown), because it may have happened.

**Limits.** A handler that itself waits on a dead connection still holds `close()`. On Neon over WebSocket with a runtime whose `WebSocket` has no `terminate()`, such as Node's own, the socket of a dead peer is abandoned to the runtime's close timeout. On Neon over HTTP with a `connect({ signal })` or `timeout` client, a request sent after startup carries no abort signal and `close()` does not wait for it, as before.

`DriverPool.close()` in the contract takes no argument. The adapters take an optional grace in milliseconds, which only the client passes. A pool the caller opened is still theirs to close.
