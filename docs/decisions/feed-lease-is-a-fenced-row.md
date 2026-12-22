# feed-lease-is-a-fenced-row — Feed lease is a fenced row

- **Status:** accepted
- **Area:** runtime, dialects
- **Supersedes:** none

---

Amends D374, `decision:the-change-feed-and-close-tell-the-truth`, and `decision:one-spelling-per-idea-and-no-silent-form` on where a named watch can run.

**The problem.** A named watch held a session advisory lock on a reserved connection for its whole life. Five feeds held five backends, a pool of one (PGlite, `max: 1`) was refused with OKM1120, and behind a transaction pooler a second path ran the handler inside a transaction that held the lock, the snapshot horizon, and a pooler server connection.

**The lease is a row.** `okm_feed_leases (rel, name, holder, until, epoch)` is a managed table beside `okm_cursors`, added by an expand step. A pass starts with one statement on the server clock that inserts the row, or renews it when the holder is the same, or takes it when `until` has passed, and reads the cursor. No row back means another live holder, and the pass is a standby. `epoch` counts changes of holder.

**The cursor is fenced.** The cursor update runs only while the row names this holder and epoch, and extends `until` in the same statement. It also moves only from the position the pass read, so a pass that read an older cursor cannot move it. Zero rows means the lease is lost: the pass ends and the consumer is a standby. With `transaction: true` the handler's writes and this update commit together, so a stalled holder's writes roll back. The handler never runs inside a transaction that locks the lease row; the row is locked only from the update to the commit.

**Time.** A lease lasts 15 s. It is one constant and not an option. A pass renews it every 5 s while it runs, and an idle feed writes nothing. `stop()` deletes the row. A takeover after a crash waits for the expiry and the standby's next wake.

**One path.** The session lock, the transaction-pooler path, the pool-size check, the need for a pool that can reserve a connection, and OKM1936 are removed. The in-process map stays: a second subscription of one name on one pool is a standby with no statement.

**Limits.** A consumer whose `maxLag` is over 15 s lets the row lapse between passes, so the name can move between processes from pass to pass. One pass at a time still moves the cursor. On a pool of one with `transaction: true`, a renewal waits behind the handler transaction, so a handler over 15 s can lose the name to another process. A delivery without `transaction: true` stays at least once: a holder that stalls past its lease and the holder that replaced it can both run the handler for one batch.

**Upgrade.** A database that already has a feed needs the migration before the new runtime runs a named watch. A process on the old version holds an advisory lock that the new version does not read, so for the length of a rolling deploy both can deliver one batch.
