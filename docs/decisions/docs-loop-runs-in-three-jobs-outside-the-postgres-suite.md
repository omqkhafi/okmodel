# docs-loop-runs-in-three-jobs-outside-the-postgres-suite — Docs loop runs in three jobs outside the Postgres suite

- **Status:** accepted
- **Area:** ci
- **Supersedes:** docs-loop-runs-on-postgres-18-when-its-inputs-change

---

`tests/docs-examples-pg.test.ts` was about 11.5 minutes on CI, alone on one suite shard, and set the wall time of a pull request. It now runs as `docs loop / 18 (i/3)`: `OKM_DOCS_SHARD=i/3` takes every third program in path order, and the other tests of the file run on shard 1 (`scripts/docs-shard.ts`, held by `scripts/docs-shard.test.ts`). The jobs run when the plan says `postgres` or `docsloop`. When only handbook pages can change the result, the plan's `docspages` limits them to those pages. The suite excludes the file (`scripts/postgres-exclusions.ts`), so Before release runs it in its own jobs, three per major.

The driver floor jobs run on a pull request only when it touches `src/adapters`, `packages/harness`, `package.json`, `bun.lock`, or `postgres-suite.yml` (plan output `floors`). The suite workflow takes `shards` and `floors` inputs, so a diff that wants only floors starts only floors. Before release runs them always.

`pr:check` runs the fast part by default: it now includes `docs code` and the registry and snapshot tests, and leaves `bun test --changed`, the full docs loop, lifecycle, composition, and the examples to `--full`. CI is the authority for those.
