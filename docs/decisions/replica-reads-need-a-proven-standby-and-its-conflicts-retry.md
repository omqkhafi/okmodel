# replica-reads-need-a-proven-standby-and-its-conflicts-retry — Replica reads need a proven standby, and its conflicts retry on the primary

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A replica is read from only while it is a standby of the primary. Each probe adds `pg_is_in_recovery()` to the health statement, so a warm read costs no round trip, and a server that says `false` is out until a probe says `true`. An answer applies only if its read started after the one the endpoint already holds, so a slow probe cannot undo a later promotion. Once per endpoint, and again when its circuit closes after being open, `system_identifier` from `pg_control_system()` is compared with the primary's. A different cluster gets no reads and one warning. A server that will not say (42501, or no function) keeps reading and gets one warning naming the grant. There is no timeline check: it lags at restartpoints and `pg_walfile_name` errors in recovery. The `replicaState` seam skips both checks. A logical-replication subscriber is another cluster, so it gets no reads.

A standby's own failures retry once on the primary for automatic reads, in two groups with their own `onRoute` reasons, `fallback:recovery-conflict` (40001, and 40P01 only from `CheckRecoveryConflictDeadlock`) and `fallback:replica-refused` (25006, 0A000, 55000, 42P01). Neither counts toward the circuit. A 25006 run on the primary is a write, so the watermark rises after it. Reads of unlogged tables, known from the schema, go to the primary at once as `fallback:unlogged`. Pinned reads, `route: "replica"`, and `Fallback.error` keep the error, and a read that fails on the primary returns that error. `RouteEvent.reason` was already an open string, so no public type, option, or error code changes. The schema's table model gains an internal `unlogged` flag for the static route.
