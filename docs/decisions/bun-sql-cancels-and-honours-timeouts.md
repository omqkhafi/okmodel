# bun-sql-cancels-and-honours-timeouts — Bun.sql cancels and honours timeouts

- **Status:** accepted
- **Area:** adapters
- **Supersedes:** D224

---

Since Bun 1.4.4 `Query.cancel()` sends a real CancelRequest and the backend stops with 57014. D224 refused a positive `timeout` on Bun.sql because 1.4 could not do that, so `BUNSQL_CAPABILITIES.cancel` is now `true` and the four `noTimeout` calls in the Bun adapter are gone. A positive `timeout` on a call, `batch()`, and `tx()` is honoured, and read streams and transactions keep their deadlines. PGlite blocks the event loop while a statement runs and Neon cannot cancel, so both keep OKM1111 under D224.

A reserved Bun connection no longer snapshots a pool-wide close counter. The counter was bumped by `onclose` for every pool connection, so an idle sibling closing made the next statement of an open transaction fail with 08006 before it was sent (a never-sent COMMIT surfaced as OKM1401). A sibling closing leaves the reserved backend and its transaction intact. When the reserved backend itself dies, Bun rejects every later statement on that handle and never re-dials it, and `guard()` already marks that rejection lost.
