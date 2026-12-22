# docs-loop-runs-on-postgres-18-when-its-inputs-change — Docs loop runs on Postgres 18 when its inputs change

- **Status:** superseded by docs-loop-runs-in-three-jobs-outside-the-postgres-suite
- **Area:** ci
- **Supersedes:** none

---

The Postgres 18 suite starts for `src/dialects`, `src/runtime`, and `src/tooling/migrate`. The docs loop (`tests/docs-examples-pg.test.ts`) compares what every handbook program prints with the output fences beside it, and it can break on a diff that touches none of those: a handbook page, the loop itself, the CLI it spawns, a contracts or adapters file. After #768 and #769 merged back to back, main's docs loop stayed red on 12 `.check.out` outputs and no pull request check said so.

A diff now starts a `docs loop / 18` job, which runs that one file on Postgres 18 and is part of `gate / check`, when it touches a page under `site/content/docs/`, anything under `src/` or `packages/harness/`, the loop's import closure, `package.json`, or the lockfile. The list is not a second one: `scripts/ci-paths.ts` reads `docsLoopInputs()` from `scripts/docs-loop-cache.ts`, the list the loop's result cache already hashes, so the filter and the cache cannot disagree. Every `src/` directory is in it because the loop spawns `src/tooling/cli.ts`, whose imports reach `contracts`, `dialects`, `runtime`, `adapters`, and `tooling`, and the programs import the package entries built from them.

A diff that starts the suite does not start the job: the `tx` shard holds the loop, so it runs once. The job is its own, not a shard call, because the shard is 88 files and 10 to 18 minutes on a runner while the loop file is about 9. A diff that touches none of these paths, such as `docs/`, `examples/`, `tests/lifecycle`, or other scripts, is not slowed down. The gate treats the job like the others: success or an unrequested skip is green, failure and cancellation are red.

A docs-only pull request now takes about 10 minutes instead of about 2.
