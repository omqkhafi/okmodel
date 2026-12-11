# validate-is-its-own-step-and-timestamp-casts-pin-utc — Validate is its own step and timestamp casts pin UTC

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm migrate apply` repeats less and says more, and a cast between `timestamp` and `timestamptz` no longer depends on the session. The `okm_steps` journal, the migration file format and `okm_history` do not change. No new option, error code or export.

**Concurrent index retry.** A `CREATE INDEX CONCURRENTLY` that waits on a snapshot holder fails with 55P03 under `lock_timeout` and leaves an invalid index. The next attempt then failed on the leftover index name, so the retry never got to run. `LockWaiter.run` now takes a `repair` hook that runs after each 55P03 and before the pause; the step engine probes there and drops a partial index. It waits no longer and retries no more often than before. The probe reads `pg_index` through a left join and answers `unknown` for a name that is not an index. `indexBuildInProgress` reads only the current database, so a build of the same name in another database does not block the cleanup. The lost-connection fix, the detail and `next` are one instruction: `DROP INDEX CONCURRENTLY <index>. Then run apply again.` The header of `lock-wait.ts` describes what the file does.

**`NOT VALID` and `VALIDATE` are two steps.** A foreign key add is `SHARE ROW EXCLUSIVE; SHARE ROW EXCLUSIVE on <referenced>` (it was `ACCESS EXCLUSIVE; ...`); a check add stays `ACCESS EXCLUSIVE`. The `validate-constraint` step is `transactional: false`, so it commits alone: in one transaction the add's lock stayed until the scan ended. With 400 rows at 5 ms a row, a writer waited 10 ms against 2070 ms in one transaction. A failed validate leaves the `NOT VALID` constraint and its journal row; the resume runs the validate only, on the same constraint. The step failure text keeps the server's `DETAIL` (`Key (owner_id)=(7) is not present in table "owners".`). "Finished steps are not repeated" was wrong for a step that rolled back with its transaction. It is now: "Steps committed earlier are not repeated. A step that rolled back with its transaction runs again."

**OKM1532 does not fire on the planner's own pair.** A foreign key validate on a column the same migration adds is all `NULL`; the lint exempts it through a `waived` hook that also keeps an old file with that pair from being refused for an override that no longer matches (OKM1510). A key on a column that already holds rows is still refused. Partition and domain validate pairs are left as they were. Other validate exemptions keep their stale-allow behaviour; only OKM1532 has `waived`.

**Extension objects.** `pg_depend` rows with `deptype = 'e'` do not make a target non-empty. An extension in `public` (`pg_trgm`) no longer makes the target non-empty (OKM1851); a real table is still refused.

**OKM1538.** The fix said a safe form could come in a later step. The Type change page was right: okmodel writes none for a rewriting type change, and the recipe is five migrations. The registry text now says that and points at the page. The page was not changed.

**Timestamp casts.** `timestamp` to `timestamptz` and back read the session `TimeZone` through a bare cast, so two sessions stored different instants. The statement is now `using "col" at time zone 'UTC'`, and the step header says `-- Time zone UTC: ...` for each direction. A test applies the same file under two `TimeZone` settings and gets the same stored values.

**Plan hash.** `planHash` covers the SQL and the operation class, not the lock or `transactional`. A file generated before this change (the old plan text, and before #821) is accepted by `okm migrate verify` and applied; a regenerated file carries the new hash. The files are kept in `tests/fixtures/old-migrations` and run by `tests/old-migrations-pg.test.ts`.

**Breaking.**

- The plan SQL and plan hash of a `timestamp` and `timestamptz` change are new (`using ... at time zone 'UTC'` and a header line). A plan regenerated from the same schema differs from an earlier one.
- The lock header of a foreign key add is `SHARE ROW EXCLUSIVE`; a `NOT VALID` or `VALIDATE` pair writes `-- transactional: false` on the validate step, and a regenerated plan shows it.
- The failure and fix texts for OKM1538, OKM1940 and OKM1952, the lock-timeout tail and the step failure message changed; a script that matches the old words breaks.
- OKM1532 no longer refuses a foreign key on a column added by the same migration.
- A target that holds only extension objects is empty for provisioning.

Not verified: PostgreSQL 15, 17, 18 and 19 (the local run is 16), and Windows.
