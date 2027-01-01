# roles-apply-takes-inherit-false-on-postgresql-15 — Roles apply takes inherit false on PostgreSQL 15

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

Amends D344 and `decision:role-usage-follows-grants-and-memberof-names-keys`, which say PostgreSQL 15 refuses every membership option, and D344, which lists what `okm roles apply` aligns on a role that exists.

PostgreSQL 15 has no `INHERIT` option on a membership. The role has `NOINHERIT`, which covers all its memberships. The two mean the same for a role that has at least one membership when every one is `inherit: false`, with `set` and `admin` absent or at their defaults (`set: true`, `admin: false`). For such a role `okm roles apply` creates it `noinherit`, or runs `alter role ... noinherit` before the first grant, and grants with no option. It prints a line only when it alters. PostgreSQL 16 and later do not change.

On PostgreSQL 15 `apply` refuses with OKM1914, before any change:

- Any other use of options. One membership that inherits beside one that does not cannot be written with a role attribute, `inherit: true` asks for the opposite, and `set: false` and `admin: true` have no form a grant there takes.
- A membership the role holds and the config does not declare. `NOINHERIT` would stop the role inheriting from it, and the config does not say so.
- A role that owns the current database. It is a member of `pg_database_owner` with no row in `pg_auth_members`, and `NOINHERIT` takes away its `CREATE` on `public`.

`apply` also gives `LOGIN` to a role that exists, has `env`, and is `NOLOGIN`, on every major, because the entry says it is a login. It never sets the password. An entry without `env` keeps the database's login flag.

Before the first `create role`, `apply` checks that this login may create the missing roles and alter every existing role it will alter, so a refusal leaves nothing changed. On PostgreSQL 15 `CREATEROLE` alters any role that is not a superuser or a replication role. The `ADMIN OPTION` rule is PostgreSQL 16.

`okm roles status` lists memberships with options on PostgreSQL 15 too: `inherit` from the role's attribute, `set` true, `admin` from the membership. A declared login that is `NOLOGIN` reports `nologin` and no login is tried.
