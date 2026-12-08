# table-storage-unlogged-fillfactor-autovacuum — Table storage unlogged fillfactor autovacuum

- **Status:** accepted
- **Area:** dialects
- **Supersedes:** none

---

`table()` accepts `storage` with `unlogged`, `fillfactor` (integer 10 to 100), and `autovacuum` (the `autovacuum_*` storage parameters, camelCase, with the type and range PostgreSQL 15 to 19 accept). The catalog stores `unlogged` only when it is true, fillfactor as an integer, and autovacuum values as canonical text under the SQL name. A table that omits `storage`, sets `{}`, or sets `unlogged: false` alone keeps the hash and the `create table` text it had before.

No existing step kind matches `ALTER TABLE ... SET UNLOGGED`, `SET LOGGED`, `SET (...)`, or `RESET (...)`. The smallest extension of the existing step model is two kinds. `set-persistence` is class contract, operation class data, weight `rewrite`, lock ACCESS EXCLUSIVE, and it is subject to the existing `--allow-blocking` gate. `set-reloptions` is class expand, operation class additive, lock SHARE UPDATE EXCLUSIVE, and the statement says it is metadata-only for existing rows. `CREATE UNLOGGED TABLE` stays `create-table`. The `create-table` pattern also accepts the `unlogged` word, and a table that is not unlogged still matches the previous text.

A partitioned parent cannot set `unlogged`, fillfactor, or autovacuum (OKM1932). PostgreSQL 18 and 19 reject an unlogged partitioned table. PostgreSQL 15 to 17 accept `CREATE UNLOGGED` on the parent and then ignore `SET UNLOGGED` / `SET LOGGED`, so the declaration refuses it on every version. Fillfactor and autovacuum on a parent are refused on every version (15 says the parameter is unrecognized; 16 to 19 say a partitioned table cannot take storage parameters). A partition child follows the ordinary rules. `watch` is not a publication: its trigger uses `pg_notify`, which works on an unlogged table, so the combination is allowed. There is no temporary-table option and no publication declaration, so those refusals stay the server's at apply time.

Check compares `pg_class.relpersistence` and the modeled keys of `pg_class.reloptions`. Parameters this option does not declare (`parallel_workers` and the rest) are ignored. Bool text and numeric text are canonicalized, so `on` matches `enabled: true` and `0.020` matches `0.02`.

This is additive. No `ErrorKind` was added. Unknown names and bad values use OKM1060. A parent that cannot carry storage uses OKM1932.
