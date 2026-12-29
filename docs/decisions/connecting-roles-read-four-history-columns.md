# connecting-roles-read-four-history-columns — Connecting roles read four history columns

- **Status:** accepted
- **Area:** tooling, runtime
- **Supersedes:** none

---

Adds to D232, which granted the application role `SELECT` on `okm_meta` and nothing else.

**The problem.** When the hash in `okm_meta` is not the app's, `connect()` reads `okm_history` to see whether every migration since the app was built is `expand` (D197). A limited role could not read that table, so an app that was already deployed was refused at its next restart after any migration, even one that only added a column. The refusal was OKM1520 and said the database was behind the app, which was not true.

**The grant.** Every command that grants `SELECT` on `okm_meta` now also grants `SELECT (migration_id, step_index, class, catalog_hash)` on `okm_history`, to the same roles: `migrate apply` (an empty database and a run with nothing pending included), `migrate apply --fleet`, `push`, `provision`, and `migrate baseline`. A database an earlier version made gets it from its next `migrate apply` or `push`. `okm_steps` and `okm_backfill` stay closed.

**Why four columns and not the table.** They are what the startup query selects and sorts by, and nothing else. `applied_at` says when a team deploys, and a column a later version adds could hold more. A table grant would open that column to the app role the day it is added. A column grant does not. The list is `HISTORY_COLUMNS`, which the grant and the error share, and a test compares it with the query.

**When the grant is missing.** `connect()` throws OKM1825, kind `forbidden`, and names the columns, the table, and the statement to run. It says nothing about the schema, because nothing was compared. Any other failed read of the history stays OKM1520.

**Not drift.** The grant is a runner statement, like the one on `okm_meta`. It is not in the catalog, so `check`, `push`, and `generate` do not see it, and `okm pull` leaves grants on the four ledger tables out of its count. `okm access` lists what a role holds, so it shows them.
