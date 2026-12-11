# only-a-typed-read-is-replayed-and-a-lost-call-is-unknown — Only a typed read is replayed and a lost call is unknown

- **Status:** accepted
- **Area:** runtime, adapters
- **Supersedes:** none

---

Closes the open choice in the last paragraph of `decision:a-lost-reply-on-a-single-write-is-outcome-unknown`, and replaces the text rule Bun.sql used to decide a replay.

**A procedure.** `run()` of a procedure outside `tx()` is one `CALL` on the pool. A lost reply on it is OKM1402, kind `outcome_unknown`, not retryable. A procedure is not known to be a write, and a caller cannot read its effect back, so the call is treated as a write: the procedure may have run. The mark is the one `runWrite` sets, through `markSent` in `src/runtime/tx.ts`, so there is one spelling. Inside `tx()` nothing changes: the rollback settles the call, and the error stays `unavailable` and retryable. A connect that never opened (refused, DNS, closed pool, acquire timeout, bad password) stays `unavailable` and retryable, because the mapper skips the mark for an unsent failure. Measured before the change on a procedure that inserts one row, behind a proxy that passes the `CALL`, lets the server commit, and drops the reply: postgres.js and node-postgres reported `unavailable` with "Retry the call." and one row; Bun.sql reported success and two rows.

**Bun.sql replays only what the caller declares.** `ExecuteOptions.replay?: true` says the caller declares the statement a typed read that may be sent again after a lost connection. Only Bun.sql reads it. The adapter sends a statement again once, and only when `replay` is `true`, the pool belongs to a client, the transaction depth is 0, and the failure is a lost query, as before. The statement text is no longer read. `retryableRead`, a deny list of statement starts, is deleted: it replayed `call`, `merge`, `do`, `lock`, `notify`, `execute`, `explain analyze delete`, and any `select` of a function that writes (`select pg_notify(...)`, `select some_volatile_function()`). No text rule can know what a function does.

**Who sets it.** The typed read path sets `replay` at the one place that builds its call options: `find`, `one`, `count`, `exists`, `page`, `aggregate`, `ancestors`, and `descendants`, including the observed variant. A trusted raw fragment inside a typed read is the caller's declaration that the read does not write; the call path does not know it at that place, so the flag is set for every typed read. A row lock exists only inside `tx()`, whose held connection never replays, so the flag does nothing there. Not set: procedures, typed raw reads, class-raw reads and writes, `raw(db, sql)`, notify, advisory locks, and the statements inside watch and observe. Three kinds of internal read set it, because each runs on a pool socket that may have sat idle and none writes or notifies: the server version check at `connect`, the `to_regclass` probe in the feed doctor, and the replica health, ping, and capability probes of a topology. A raw read the caller declares is not replayed: on Bun.sql it fails with `unavailable`, retryable, and the caller decides. A topology router forwards the field to the endpoint pool.

**Not changed.** postgres.js and node-postgres never replay a statement (measured). Reads on other drivers, `tx()`, and `batch` are unchanged. No new error code, no new `ErrorKind`, and no public option other than `replay` on the driver contract's `ExecuteOptions`.

**Breaking.** On Bun.sql a raw read is no longer replayed after a lost connection.

**Size.** Bun.sql's `outcome` client and its rejected-query helper moved from the startup graph into lazy modules, so the Bun connect entry does not grow.
