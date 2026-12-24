# ci-runs-one-static-job-and-a-title-edit-runs-no-tests — CI runs one static job and a title edit runs no tests

- **Status:** accepted
- **Area:** ci
- **Supersedes:** none

---

GitHub runs 20 jobs at once for the account, and other repositories share them, so a pull request that starts more waits on itself. Static checks, the typecheck, the build, the size and entry-cost reports, and the pack contract are one job, `static`, whose steps all run after an earlier one failed. No job builds `dist` for another: the build takes seconds, less than the job that uploaded it and the wait for it. The title lint and both label steps are one job. The composition cases are ordinary files of the Postgres suite, and the pooler proof and the framework examples are one job of the suite workflow.

An `edited` event does not cancel the run of its commit. A title edit runs the title job alone, and `gate / check` passes when that lint passes and every other job of the last full run of the commit passed or was skipped. A body edit repeats the last `gate / check`.

`scripts/ci-gate.ts` reads `toJSON(needs)` and the plan. A job the plan asked for must be `success`, a job it did not ask for may be `skipped`, and anything else fails, a job the gate does not know included. Every `bun test` in a workflow and in the Postgres suite passes a 30 s timeout, because Bun 1.5.0 does not read `[test] timeout` from `bunfig.toml`.
