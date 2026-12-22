# no-workflow-uses-pull-request-target — No workflow uses pull_request_target

- **Status:** accepted
- **Area:** ci
- **Supersedes:** none

---

Since 2026-12-02 GitHub blocks `pull_request_target` in a public repository unless an Actions event policy allows it. A blocked run ends in `startup_failure` with no job and no log. `.github/workflows/pr-meta.yml` used that event for title edits, and its runs from 2026-12-05 on all ended that way. No change to a workflow file lifts the block.

The trigger is removed and `pr-meta.yml` is manual (`workflow_dispatch`). A title edit is already covered: `ci.yml` runs on `pull_request: edited`, and `label / paths` and `lint / pull request` run when the title changed. No policy is added, so no workflow holds a write token for an event a fork can raise. The cost is that a fork pull request gets no `type:` or `area:` label from a workflow, because `label / paths` skips forks and their token is read-only. A maintainer dispatches `PR meta` for it. `tests/release-gate.test.ts` fails if a workflow names the event again.
