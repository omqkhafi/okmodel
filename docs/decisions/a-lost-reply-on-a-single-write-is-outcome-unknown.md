# a-lost-reply-on-a-single-write-is-outcome-unknown — A lost reply on a single write is outcome unknown

- **Status:** accepted
- **Area:** runtime, dialects
- **Supersedes:** none

---

A single autocommit write whose connection dies after the statement was sent is OKM1402, kind `outcome_unknown`, and is never retried. The row may have been written. A retry would write it again.

The calls are a typed write (`insert`, `update`, `delete`), a typed `raw(db, sql, params)` write, and a class raw write (`raw(handle, Class, "write", fragment)`). Each is one statement on the pool. `runWrite` sets `okmSent` on the driver error when that statement is the only one and the session is outside `tx()`. The mapper turns `unavailable` plus that mark into OKM1402, unless the failure is a connect that never opened. A refused connection, a DNS failure, a closed pool, an acquire timeout, and a bad password stay `unavailable` and retryable.

A read is not marked. A write inside `tx()` is not marked, and a lost `COMMIT` stays OKM1401. A batch that runs as its own transaction is not marked.

Class raw reaches `runWrite` through the loader the client already stores on the lane, the same door typed `raw()` uses. The dialect does not import the runtime, and a static import of the write runner from `okmodel/pg` would enter the featureless startup graph. A class-raw read still calls `pool.execute`. When a write observer or a query observer is attached, that write is reported as `raw` on the handle's table. With neither, the call does not build the record. Notices on the result go to `hookm`, as they do for a typed raw write.

There is no `LostCommit.resolve` for one statement. `tx({ onLostCommit: LostCommit.resolve })` reads a transaction id the server returned before `COMMIT`. One statement delivers no transaction id before the reply, so the caller looks the row up by an idempotency key.

A `CALL` from `fn({ kind: "procedure" }).run` is one statement on `pool.execute` and does not set the mark. A procedure is not known to be a write, so marking every lost `CALL` would report `outcome_unknown` for a read. That choice is open.

No new error code, `ErrorKind`, or field.
