# an-unknown-tx-outcome-can-be-resolved-from-the-server — An unknown tx outcome can be resolved from the server

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A connection that dies after `COMMIT` was written and before the answer arrived leaves a transaction that may or may not have committed. The runtime reported that as `OKM1401` (`outcome_unknown`) and left the question to the caller, who can only answer it with an idempotency key. `tx({ outcome: "resolve" }, fn)` asks the server instead, and `connect({ tx: { outcome: "resolve" } })` makes that the default. A call's own `outcome` replaces the default, and `"unknown"` turns it off for one call. Nothing changes without the option: no statement, no round trip, and the same `OKM1401`.

How it works, on PostgreSQL 15 to 19:

- Before `COMMIT` the transaction runs `select pg_current_xact_id_if_assigned()::text` as its own statement. `NULL` means the transaction wrote nothing, so no check is ever needed and none is made. This is the only cost of the option: one round trip in a transaction that wrote, and none in one that did not (`tests/tx-outcome-pg.test.ts` counts it through a message-counting relay).
- When the connection is lost around `COMMIT`, the runtime opens one fresh connection to the primary, from the adapter's own URL and never to a replica, and runs `select pg_xact_status($1::xid8)::text`. `committed` makes `tx()` resolve with the callback's result. `aborted` throws the original connection failure. `in progress` and anything else the server cannot settle stay `OKM1401`.
- A lost connection is told apart from a refused `COMMIT` by `isConnectionLost()`. A `COMMIT` the server answers with an error (a deferred foreign key, a serialization failure) carries its own SQLSTATE, is never a lost connection, and asks nothing.
- The check is bounded by constants in `src/runtime/tx-probe.ts`: 3 attempts, 200 ms apart, 2 s in all, and 1 s to connect. `tests/tx-outcome-pg.test.ts` imports them and asserts the attempt count, the gap, and the total. A call that gave up (a signal, a timeout) is never answered late.
- A check that cannot reach the server fails as `OKM1403`, kind `outcome_unknown`, with the write possibly applied. No new `ErrorKind` exists: the brief's `reason: "probe_failed"` is the code, so a handler that matches `outcome_unknown` keeps working and one that wants the cause reads `error.code`.
- Observers get `resolved: "committed" | "aborted"` on the `hookm.onTransaction` event when the check settled it.

Why the answer can be trusted: the commit record is written to the transaction status log before the transaction leaves the list of running ones, so a transaction that committed is never reported aborted. Both sides were attacked in `tests/tx-outcome-pg.test.ts` with a relay that cuts the connection the instant `COMMIT` is written, and a 2,700-trial run on PostgreSQL 16 found no committed transaction reported aborted. If that ever happens the design is wrong, not the test. The check is only as good as the server that answers it: after a failover the promoted server may reuse transaction ids, and an id from the future is an error that becomes `OKM1403`. The handbook says so, and it says the idempotency key is still the right tool for a write that must not run twice.

Adapters:

- Bun.sql, postgres.js, and node-postgres each open their own single connection for the check (`DriverPool.outcome(id, timeout)`, optional, in `src/contracts/driver.ts`). The check uses the adapter's own URL, so a pooler in front of the primary is in front of the check too. It does not borrow a connection from the pool.
- PGlite carries a no-op `outcome` and is never asked: it has no connection to lose.
- An adapter that can lose a connection and cannot resolve is refused at `connect` with `OKM1131`, which names the adapter and points to the idempotency key. Neon over HTTP and over WebSocket are refused before the pool is opened. A third-party pool without `outcome` gets the same refusal.
- The topology router and `force()` forward `outcome` from the primary, so a read replica is never asked.

`tx(options, fn)` is the existing argument order, and `tx(fn, options)` stays `OKM1120`. A nested `tx` with `outcome` is refused with the other options that belong to the outermost one.

Breaking: none for code that does not set the option. `tx()` with an unknown key was `OKM1120` and `outcome` is now a key. The nested-refusal message names `outcome` in its list, which changes its text. `TransactionOutcome` is a new stable type, `DriverPool.outcome` is optional, and `ConnectOptions.tx`, `TxOptions.outcome`, and `TransactionEvent.resolved` are new. `OKM1131` and `OKM1403` are new codes (`since "0.12"`). The check code is lazy: the startup load lists of a featureless app on Node and on Bun are unchanged.

Not covered: Windows, a promoted standby that reuses transaction ids, and a transaction-mode pooler in front of the primary (the check opens its own connection, but no pooler was run in the proofs). Proved on real PostgreSQL 15, 16, 17, 18, and 19, 33 cases each (11 per driver): committed, aborted, held, check refused, read-only, refused COMMIT, connect default, without the option, interleave, cut at the instant of COMMIT, and the round-trip count.
