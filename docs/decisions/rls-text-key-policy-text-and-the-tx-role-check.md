# rls-text-key-policy-text-and-the-tx-role-check — RLS text key policy text and the tx() role check

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

**Text key.** `rlsTenancy({ type: "text" })` was refused with OKM1708 on the first scoped statement. The runtime compares the text PostgreSQL stores for each policy with the text it prints itself, and it printed `(col = (NULLIF(current_setting('app.tenant'::text, true), ''::text))::text)` for every key type. PostgreSQL drops a cast to the type the value already has, so a `text` key is stored as `(col = NULLIF(current_setting('app.tenant'::text, true), ''::text))`, with no cast and no parentheses around `NULLIF`. `pg_get_expr` printed the same text for `polqual` and `polwithcheck` on PostgreSQL 15 and 19, for all four key types `rlsTenancy` accepts. uuid is stored with `::uuid`, int as `::integer`, and bigint as `::bigint`, each with the parentheses, which is what was printed. Only `text` differed. `tenantPolicyExpression` now prints the stored form per type. The one function feeds the `CREATE POLICY` text, the first-use check, and the detection `okm pull` uses to declare the tenancy again, so pull recognizes a text-key database and `okm check` plans no policy change after apply.

The catalog hash of an `rlsTenancy` schema with a text key changes, because the policy text is part of the catalog. No text-key schema could pass the first-use check before, so none could serve a scoped statement. A project that applied one still holds the old text in its last migration: `okm check` is clean against the database, `okm generate` reports no changes, and `okm migrate check` reports OKM1549 until that migration is replaced. The other three key types print what they printed.

**Role check inside tx().** See the section added with that fix.
