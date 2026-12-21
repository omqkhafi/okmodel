# a-signed-session-context-replaces-raw-rls-settings — A signed session context replaces raw RLS settings

- **Status:** accepted
- **Area:** runtime, dialects
- **Supersedes:** none

---

With `sessionSettings({ signed })` the tenant, the unscoped flag, and every setting travel as one HMAC-SHA-256 value in `okm.ctx`, set with `set_config(..., true)`. A SECURITY DEFINER verifier `okm_ctx()` checks the signature and the time before it parses anything, and invoker getters with every operator and function schema-qualified read the verified JSON. Generated tenancy policies call the getters inside `(select …)`, so a raw `set` of any name widens nothing and the planner evaluates the call once per statement. Keys are stored as ikey and okey pads, never as secrets, synced by `okm migrate apply` from the list in the schema (new key first, an empty list refused), and kept out of the ledger and the catalog hash. `hatches: { by, unscoped }` refuses `unscoped()` for callers whose kind is not listed (OKM1703), `unscoped: false` removes a table's cross-tenant read policy, and `rlsTenancy(...).tenant` prints the getter the generated policy uses. Unsigned mode keeps today's settings and gains the `(select …)` wrapper. The check on `hatches` is client-side: the database trusts any holder of the key.
