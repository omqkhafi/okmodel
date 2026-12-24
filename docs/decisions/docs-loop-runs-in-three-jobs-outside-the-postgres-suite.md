# docs-loop-runs-in-three-jobs-outside-the-postgres-suite — Docs loop runs in three jobs outside the Postgres suite shards

- **Status:** superseded by an-optional-job-starts-only-for-what-can-change-its-result
- **Area:** ci
- **Supersedes:** docs-loop-runs-on-postgres-18-when-its-inputs-change

---

`tests/docs-examples-pg.test.ts` was about 11.5 minutes on CI, alone on one suite shard, and set the wall time of a pull request. It is no longer dealt to a suite shard. `OKM_DOCS_SHARD=i/3` takes every third program in path order, and the other tests of the file run on shard 1 (`scripts/docs-shard.ts`, held by `scripts/docs-shard.test.ts`). The suite workflow runs the three parts on every major it is given, so a release covers what it covered before. A pull request that does not start the suite runs them as `docs loop / 18` when the plan says `docsloop`. When only handbook pages can change the result, the plan's `docspages` limits them to those pages. `scripts/postgres-exclusions.ts` keeps the file out of the shard deal. A change to what defines the suite starts it on a pull request.

The driver floor jobs run on a pull request only when it touches `src/adapters`, `packages/harness`, `package.json`, `bun.lock`, `scripts/ci-driver-floor.ts`, or `postgres-suite.yml` (plan output `floors`). The suite workflow takes `shards` and `floors` inputs, so a diff that wants only floors starts only floors. Before release runs them always.

`pr:check` runs the fast part by default: it now includes `docs code` and the registry and snapshot tests, and leaves `bun test --changed`, the full docs loop, lifecycle, composition, and the examples to `--full`. CI is the authority for those.
