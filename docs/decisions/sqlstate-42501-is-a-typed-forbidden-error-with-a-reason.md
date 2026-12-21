# sqlstate-42501-is-a-typed-forbidden-error-with-a-reason — SQLSTATE 42501 is a typed forbidden error with a reason

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

SQLSTATE 42501 maps to the kind `forbidden`, code `forbidden`, status 403. It was `driver`, so a caller could not tell a refused caller from a failing driver and answered 500 for a 403. The one 42501 that stays `driver` is a refresh of a materialized view by a role that does not own it (reason `not_owner`).

`fieldReason` is one of three words, typed as `ForbiddenReason`: `privilege` for a missing grant (`permission denied for table|view|sequence|schema|function`), `policy` for a row-level security check (`new row violates row-level security policy ["name"] for table "t"`), and `returning` when the named policy is a SELECT policy and the statement was a write that sent RETURNING. `fields()` answers `{ policy }` when PostgreSQL names one, and `{}` otherwise. It has no `command` field. The `fix.summary` names the table and the policy or grant, and never a row value. For `returning` it says the caller may write but not read the row and to pass `{ returning: false }`.

The `returning` reason is decided from the catalog, not from the message: the runtime reads the policy's command from `pg_policy` by policy and table name, once per pool and pair, and only for a write that sent RETURNING and was refused by a named policy. A lookup that fails, or a policy whose command is not exactly SELECT (an `ALL` policy refuses both ways), keeps `policy`. `mapPostgresError` stays synchronous. The runtime hands it the answer in `options.write`.

A refusal is never retried and never `outcome_unknown`. Reason: the caller's role or policy decides it, and a second attempt as the same role fails the same way. Reason: later units add `context`, `key`, and `hatch` to the reasons, so the union is exported from the error contract and the base `fieldReason` stays `string`.
