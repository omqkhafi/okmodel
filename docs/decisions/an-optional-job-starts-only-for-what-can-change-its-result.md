# an-optional-job-starts-only-for-what-can-change-its-result — An optional job starts only for what can change its result

- **Status:** superseded by a-pull-request-runs-the-areas-it-touches
- **Area:** ci
- **Supersedes:** docs-loop-runs-in-three-jobs-outside-the-postgres-suite

---

Jobs started by file name, not by effect. A release edited `version` and paid for the docs loop and seven floor jobs. Four floors installed the version the lockfile already had. A pull request that changed only a `-pg` test passed without running it (#954, #961, #965).

`scripts/ci-paths.ts` holds the rules. Every path is on a list: `STARTS_NOTHING`, `RULED`, or `EVERYTHING`, and a path on none starts every job. `package.json`, the workspace manifests, and `bun.lock` are read by content (`scripts/ci-manifest.ts`): `version` starts nothing; `files`, `bin`, and `exports` start the pack check, and `exports` the site tests; a driver range starts that driver's floors; another locked driver version also starts the suite, which is what runs it; any other change starts everything. The `changes / filter` summary has one line per skipped job.

A floor job is planned per driver and version. A driver is in the plan when its adapter files, an adapter file every driver shares, or a harness file its suites import changed. When the suite runs, a version equal to the locked one is left out; when it does not, the version stays, since nothing else runs it. The plan asks the registry for `latest` and keeps the job when it gets no answer. The time-zone files are no longer part of a floor job: suite shard `s2` runs them on the locked drivers in both zones. Before release runs every floor.

The Postgres test files a diff changes always run on Postgres 18: in the suite, or else in `changed postgres / 18` with the lane rules of a shard. The two lifecycle files run in `lifecycle / 18` and the PgBouncer files in the pooler job, which have what those need. When the suite runs, `test / changed` leaves its files out.

The site tests and `docs code` are in `gate / check` and no longer in the Site workflow. They start for `site/`, `src/tooling`, `src/dialects`, or `exports`, so a change to the README, the changelog, or `docs/` alone does not run the site tests that read them. `dogfood / migrate plan` has its own path filter. The docs loop is two jobs, since its file runs four workers.

Every `edited` event lints the title, a body edit too, and takes every other result from the last full run. GitHub drops a waiting run when a newer one is queued, so a body edit that copied the last gate could leave a new title unlinted. This changes that part of `decision:ci-runs-one-static-job-and-a-title-edit-runs-no-tests`.
