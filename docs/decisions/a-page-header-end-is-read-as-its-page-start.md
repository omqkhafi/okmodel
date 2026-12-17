# a-page-header-end-is-read-as-its-page-start — A page header end is read as its page start

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

The session watermark is the primary's `pg_current_wal_insert_lsn()` after a write, and a replica serves a read once its replay position has reached it. On an idle primary that position can be exactly the end of a WAL page header: 24 bytes after the page start, or 40 on the first page of a segment. A header holds no record, so a replica that has replayed everything stops at the page start and looked 24 or 40 bytes behind. On PostgreSQL 17 with a real standby, after `pg_switch_wal()` and a write that appends no WAL, the session read fell back to the primary in 20 of 20 trials on v0.12.1 and went to a replica in 20 of 20 with this change.

The insert position is now read as its page start when it is exactly page start plus the header of that page. Every other position is read as it is, including one byte past the header, a position inside the long header of a segment's first page, and a replica that has not reached the page start. The result is the position of the last record's end, which is what a replica reports once it has replayed that record. The page size and the segment size come from `wal_block_size` and `wal_segment_size` on the primary, read once per client with the first position read (one `select current_setting(...)` on the primary, then none), and are not hardcoded, because a server can be built or initialised with other sizes. A server that does not report usable sizes, or a read of them that fails, leaves positions as they were read, which is the behaviour before this change.

The comparison is made where the position is read, so the watermark, the primary position used for `maxLag`, and the route all see the same value, and the primary position still never moves backwards (a later page start below an earlier reading is ignored). No option, error code, or exported name changed.
