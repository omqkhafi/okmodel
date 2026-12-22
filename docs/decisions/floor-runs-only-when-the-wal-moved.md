# floor-runs-only-when-the-wal-moved — Floor runs only when the WAL moved

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

**The problem.** `maxLag` ran every subscription whatever had happened, and the handler could not tell that run from a notification. An application that drops caches on a wake dropped them every 30 seconds on an idle database.

**The cause.** A wake handler and a `listen` handler are given `{ cause }`: `start`, `notify`, `reconnect`, or `floor`. A run that covers several reports the strongest, `notify`, then `reconnect`, `start`, `floor`. A run `run()` starts with nothing pending is `floor`. A live read is still given its rows. `WakeCause` is a string union and not a frozen constant: the library says it and the caller never passes it.

**The gate.** A run that only the `maxLag` tick asked for is skipped when the database is where it was before the last completed run read it. Where it is: `pg_current_wal_insert_lsn()`, or `pg_last_wal_replay_lsn()` in recovery, and `pg_current_snapshot()`. The position is identical on an idle server, moves on every logged commit, and needs no privilege. The snapshot is compared too because a commit record is in the WAL before the commit is visible: a run that read between the two would record a position that never moves again. `pg_stat_user_tables` was rejected (it flushes up to 10 seconds late), and a per-table counter row was rejected (it serializes writers).

**What never skips.** `run()`, a notification, a reconnect, a run after one that threw, a named consumer that does not hold its name, a topology with replicas (two reads can reach two positions), and a pool where the query failed once or has not answered in two seconds. Ticks of one pool that arrive together share one read in flight, and nothing is kept after it. A live read that joins another's read records that read's position.

**A named feed writes nothing when idle.** A lease write is a commit, and it moved the WAL for every other floor run. A floor pass first reads whether there is anything to deliver to this consumer, and takes or renews the lease only then. So the lease of an idle consumer lapses, and a standby takes it when there is work. Amends `decision:a-pass-writes-the-lease-row-only-near-expiry` for floor passes.

**Limits.** An answer that changes with no write (`now()` in a `where` or a policy, a foreign table) is not seen on an idle database. The Bun.sql listen heartbeat is a `pg_notify`, which is a commit, so it moves the WAL every 30 seconds.

**Zero rows.** The insert, update, and delete triggers read their transition tables and notify only when a row was touched. A tenant trigger sends nothing for an empty token list. Truncate still notifies. A plain table's triggers gain the transition tables, so its migration drops and creates them, which is classed as a contract step.
