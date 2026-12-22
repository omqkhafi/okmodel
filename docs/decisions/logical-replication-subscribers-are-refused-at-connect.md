# logical-replication-subscribers-are-refused-at-connect — Logical replication subscribers are refused at connect

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A logical subscriber applies another server's rows beside its own writes. OKM has no proof for what a read there sees, so it is unsupported rather than half working.

A database is a subscriber while `pg_subscription` has a row whose `subdbid` is its own, enabled or not. The startup statement asks in the same round trip, and the first call of the client is OKM1957. That refuses writes with the reads: the check is at connect, so no read path has to carry its own guard. A topology replica that is a subscriber is already another cluster and gets no reads; its warning names OKM1957, and `route: "replica"` answers it when no replica is eligible. A subscription made after the client connected is not seen until the next client.
