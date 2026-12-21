# a-table-namespace-is-an-option-and-the-catalog-keeps-one — A table namespace is an option, and the catalog keeps one ledger

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

A table takes `namespace`. `schema()` still compiles every table in `public`, so the hash of a schema without the option does not change; `placeCatalog` pins a declared table to its schema, as `defineConfig({ namespace })` does for the rest. The runtime prints `table.namespace ?? catalog namespace` and adds nothing to `search_path`. The planner takes an explicit `placed` flag and lowers each change with the schema of the table it touches, because a plan may still be aimed at a scratch schema. A new schema is `create schema if not exists` (expand), run as the migration role. A changed option is `alter table ... set schema`, step kind `set-table-schema`, class contract, which moves indexes, constraints, owned sequences, and policies with the table; the planner diffs static namespaces before renames. A schema is never dropped. There is one ledger, in the catalog namespace. A declared namespace that already holds `okm_meta` is OKM1826 at apply, so an adopted database must drop the second ledger. Drift, baseline, push, replay, and pull read every declared namespace; replay uses a scratch schema `<scratch>_<name>` for each, including those only older migrations used. `namespace` on `external()` is OKM1120, since the snapshot decides. Enums, views, and functions stay in the catalog namespace.
