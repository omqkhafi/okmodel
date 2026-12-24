# push-writes-the-signing-keys-of-a-signed-session — Push writes the signing keys of a signed session

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm push` makes `okm_session_keys` hold the keys the schema lists, as `okm migrate apply` does (`decision:a-signed-session-context-replaces-raw-rls-settings`). Before, push created the table and left it empty, so every scoped statement was `forbidden` with reason `key`. The keys are written after the steps, and also when there is no step, because the key list is not part of the catalog hash. Both run as the migration role when one is configured, since it owns the table. `--dry-run` writes nothing, and an unsigned schema sends no extra statement. The rotation order does not change: a key reaches the database before any client signs with it. Tooling only. Issue: none (PR only)
