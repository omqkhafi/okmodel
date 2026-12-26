# a-policy-with-no-to-also-covers-the-reporting-role — A policy with no to also covers the reporting role

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A policy with no `to` was stored and printed as `to "app"`. The read-only client runs as `roles.reporting`, so a restrictive policy did not filter it and a permissive one gave it no rows.

A policy with no `to` that covers SELECT (`for: "select"` or `"all"`) now applies to `app` and, when the config declares `roles.reporting`, to that role. A policy for insert, update, or delete stays on `app`. An explicit `to` is printed as written, and `okm check` reports a SELECT policy that reaches `app` and not the reporting role (OKM2135).

`connect()` does not know the roles config. The catalog records the added role in `reader`, and the startup catalog leaves it out, so the hash `okm_meta` stores is the one the schema computes. A comparison with a live database keeps the role (`modelCatalog`).

A migration that only adds or removes that role is `alter policy ... to ...` with no `using`. PostgreSQL keeps the clauses a statement does not name, so no moment is without the policy and the tenant-policy lint does not read it as a rewritten predicate.

`unscoped()` on the read-only client lifts the tenant filter only, so such a policy binds it too. A console that must browse every row writes `to: "app"`.
