# a-read-only-client-runs-every-unit-read-only — A read-only client runs every unit READ ONLY

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`connect({ readOnly })` opens a client that only reads, so a console login with `BYPASSRLS` can use OKM and row-level security still applies. OKM never reads with `BYPASSRLS`: `readOnly: { role }` names the view role, and every unit runs under it. A login with `BYPASSRLS` and no view role stays OKM1707.

- The pool under every wrapper runs each unit as `begin read only`, the same prelude, the statement, `commit`. A transaction that names no isolation level is `repeatable read`.
- Writes, raw and `trusted()`, `call()`, `batch()`, `watch`, and `listen` are OKM1711 before SQL. Raw text could `set_config('role', 'none')` and read as the login.
- `readSql()` is the one SQL path: a `NO SCROLL` cursor declared over the text with a bound parameter, then `rollback`. The parameter forces the extended protocol, so a second command is refused at parse. postgres.js and Bun SQL send a text with no parameters on the simple protocol, where `select 1; commit; insert` would run all three.
- `readSql()` under `rlsTenancy` is filtered by the database on every client. A column or composite tenancy filters in the client, which cannot filter a text: there it runs on `unscoped(reason)` alone, which asked for every tenant and, on this client, cannot write. The root client and `for()` are OKM1702. The reason reaches a guard and a safety rule as it does for a typed read. On either of those, one table declared `unscoped: false` refuses `readSql()` (OKM1703), because the text is not read.
- The startup check refuses a way to write that `READ ONLY` alone would leave to the operator (OKM1712): a write privilege of the view role or of the login, and, for `readSql()`, `dblink` or `postgres_fdw`.
- `readSql()` is read-only. It is not a tenant boundary against the operator, who can drop the role inside one `SELECT` and read as the login.

The same change makes a session `role` hold on every unit: a root client with a role and no setting to send is wrapped, the signed-key check also covers the login, and the reporting role may execute the signed-context functions.
