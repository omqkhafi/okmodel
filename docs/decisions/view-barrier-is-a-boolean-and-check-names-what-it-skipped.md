# view-barrier-is-a-boolean-and-check-names-what-it-skipped — View barrier is a boolean, and check names what it skipped

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

`barrier` on a view is a boolean, so the two PostgreSQL view options `security_invoker` and `security_barrier` are independent in the schema as they are in the server. An invoker view has no barrier unless `barrier: true`, a `{ definer }` view has the barrier unless `barrier: false`, and `{ definer }` with `barrier: false` is a view created with no options. The setting stays one top-level option, and `okm pull` writes each of the four combinations in that form, so a pulled project with a plain view baselines clean. The catalog hash of the default, `barrier: true`, and `{ definer }` views does not change. `okm check` and `okm doctor` print a `database comparison skipped` notice when the target has no `okm_meta`, because a read that compared nothing must not look like a pass. The pull report counts roles, grants, and default privileges instead of printing zero, and the plan treats an `interval(n)` precision increase and a `varbit(n)` limit increase as catalog-only, each measured with `pg_relation_filenode` on PostgreSQL 15, 17, and 19.
