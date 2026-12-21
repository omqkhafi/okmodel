# pull-requests-run-the-postgres-files-they-can-affect — Pull requests run the Postgres files they can affect

- **Status:** accepted
- **Area:** ci
- **Supersedes:** D331

---

Any diff under `src/dialects`, `src/adapters`, `src/runtime`, or `src/tooling/migrate` ran the whole Postgres suite, about 45 shard-minutes, whatever it changed. A pull request now runs a suite file only when the file changed or its closure reaches a changed file. The closure is the import graph plus the repository paths a test names as strings, because tests spawn the CLI, write configs that import `src/`, and read pages. A test that loads a computed `import()` and names no `src/` path always runs, and a file that needs `dist/` reaches all of `src/`. Everything runs when the diff touches `packages/harness/`, `tests/fixtures/` (except the shard timings) or `tests/helpers/`, a `package.json`, `bun.lock`, `.bun-version`, `bunfig.toml`, a `tsconfig`, a workflow or action, or the suite runner, removes or renames a code file, or changes a `src/` file that is not a module. `scripts/ci-paths.ts` holds that list. Shards are started by measured time, about five minutes each, and none for an empty selection.

A selection by strings can miss a file, so the whole Postgres 18 suite runs on every push to `main` (`.github/workflows/postgres-main.yml`). It is outside `gate / check` and blocks nothing: a failure is a red run the same day. This replaces one part of D331, the one that said nothing runs on a push to `main`: the Postgres 18 suite alone does now. The rest of D331 stands: the After merge workflow (Before release) runs by hand and on the release candidate, with no push or schedule trigger, Release does not wait for a hand run, a failure is a red run, and no workflow opens, comments on, reopens, or labels an issue.
