# the-startup-hash-reads-what-the-schema-wrote — The startup hash reads what the schema wrote

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`connect()` without the build folder hashes the `schema()` catalog, and it has no roles config. The project load wrote configured role names into policy `to` lists and function bodies, and added `okm_refresh_*` functions for materialized views below PostgreSQL 17. Each was part of the startup hash, so a current database was OKM1520.

The catalog of a migration keeps what the config produced, because the SQL and a comparison with a live database need it, and records what the schema wrote beside it: `roleKeys` on a policy, `bodyKeys` on a function, and `fromRoles` on a function the config added. `startupCatalog` reads those. A field is absent when the config changed nothing, so such a catalog hashes as before. A snapshot written before has none of them and keeps its hash. A plan comparison ignores them.

A function body that names a role holds a `{okm_role:key}` token, which is never the configured name, so it is recorded even when the name equals the key. `ownedBy` is not in the catalog document, so it needs no record.

A database stamped with the old hash gets one migration with no SQL from `okm generate`. Its history row is `expand`.

`namespace` and `external` also come from the config and can change the hash. They stay: they place tables, so a client needs `.okm/namespace` or `.okm/externals` to query them at all.
