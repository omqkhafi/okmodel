# role-usage-follows-grants-and-memberof-names-keys — Role USAGE follows grants, and memberOf names keys

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

A role that is granted any privilege on an object also gets `USAGE` on that object's namespace, as a catalog grant planned and drift-checked (OKM1520) like the grant it follows. Only objects this catalog owns count, so a consumer catalog never grants `USAGE` on another catalog's schema, whose owner is not its migration role (OKM1825 stays). The migration role and the app role on the configured `namespace` keep their `USAGE` from `okm roles apply` (`decision:roles-apply-grants-schema-access`); the app role in any other namespace gets it from the plan. A role named in a policy also gets `EXECUTE` on the signed-context verifier and getters, and so the `USAGE` on their schema. `schema()`, `connect()`, `catalogHash`, and `startupHash` do not change: roles attach in tooling.

`memberOf` names a role one way, by its `roles` key or as a `pg_` role. `normalizeRoles` resolves the key to the SQL name, and a declared role's SQL name is OKM1910 with the key in the fix. `okm roles apply` re-grants a membership whose `inherit`, `set`, or `admin` option differs from the one the config names, and `okm roles status` shows each membership's `inherit` and `set`. PostgreSQL 15 still refuses options (OKM1914). Membership is a floor, so `grants: { app: "write", console: [] }` removes nothing from a `console` that inherits `app`: `okm check` reports that as OKM2133 (`inherited-privilege`) for a table that names the member, through chains and through `pg_read_all_data` and `pg_write_all_data`, and skips `inherit: false`. OKM1910 for a grant to an undeclared role names the key, lists the declared keys, and suggests the nearest.
