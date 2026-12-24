# GitHub

How this repository uses issues, pull requests, and the project board (D206).

## Labels

The GitHub defaults are not used. Three groups:

| Group    | Labels                                                                                   |
| -------- | ---------------------------------------------------------------------------------------- |
| `type:`  | `feat`, `fix`, `perf`, `docs`, `test`, `chore`, `refactor`, `security`                   |
| `area:`  | `contracts`, `dialects`, `adapters`, `runtime`, `tooling`, `ci`, `docs`, `tenancy`, `grants` |
| `needs:` | `decision`, `repro`, `design`                                                            |

`area:` follows the directories under `src/`. `ci` is workflows and `scripts/`. `docs` is `docs/` and the repository markdown. `tenancy` and `grants` are set on the issue. The path labeler does not add them: they are not directories under `src/` (D217).

Every issue has exactly one `type:` label and at least one `area:` label. A pull request receives the same labels from its title and its paths. `needs:` is optional and does not start a job.

## Pull requests

- Title: `type(scope): summary`. That is the only requirement. The type is one of the `type:` names. The scope is a short lowercase name, such as `runtime`, `ci`, or `docs`.
- Branch: `pNN-short-name`, the same name as the plan row.
- No closing line and no milestone.
- Body: the nine sections of `.github/pull_request_template.md`, in order, written once after the last push (`decision:pull-request-bodies-follow-one-structure`). Nothing reads the body: `scripts/pr-lint.ts` checks the title only.

A pull request update starts one Actions run, `CI`. `lint / pull request` checks the title (`scripts/pr-lint.ts`), adds `area:` from the changed files, and sets `type:` from the title (`scripts/pr-labels.ts`); a fork's token cannot write labels, so it only lints there. An edit of the title or the body starts `CI` again, and that run lints and labels the title and runs nothing else. `pr-meta.yml` runs the same two scripts by manual dispatch with a pull request number. No workflow uses `pull_request_target` (`decision:no-workflow-uses-pull-request-target`). An edit waits for the run of the same commit and does not cancel it. After an edit, `gate / check` passes when the title lints and every other job of the last full run of the commit passed or was skipped, so a fixed title needs no rerun and a red test stays red (`scripts/ci-gate-mirror.ts`). A label added with `GITHUB_TOKEN` does not start another workflow.

`gate / check` is the required status. It runs after success or failure (`if: always() && !cancelled()`). A cancelled workflow does not record a failed gate. It needs the `static` job (format, lint, layers, core purity, import once, docs, JSDoc, readme, compiler API, bundle purity, release flow, typecheck, build, size report, entry cost report, pack contract), tests for files changed since the merge base, and `lint / pull request`. A job the plan of `scripts/ci-paths.ts` asked for must succeed, a job it did not ask for may be skipped, and anything else fails (`scripts/ci-gate.ts`). Postgres 18 (six shards and the pooler proof) runs when the diff touches `src/dialects`, `src/adapters`, `src/runtime`, or `src/tooling/migrate`. A shard runs only the test files whose imports reach the Postgres gate (`REQUIRE_DOCKER`); every file, those included, runs in the `test / <group>` jobs of Before release. Files are dealt to the shards by measured time. A change to what defines the suite also runs it. A failure fails. The Postgres test files a diff changes run either way: in the suite, or in `changed postgres / 18`. When the suite runs, `test / changed` leaves its files out. A driver floor job runs only for a driver whose adapter, shared adapter, or imported harness files changed, or whose version did, and not at the version the suite already runs. The suite workflow runs the docs loop (`tests/docs-examples-pg.test.ts`) in two jobs per major, and a diff that does not start the suite but can change what a handbook program prints runs the same two as `docs loop / 18 (i/2)`. When only pages can change its result, only those pages run. The site tests run for `site/`, for every file they read outside it (`scripts/site-reads.ts`, which the run of the tests checks), and for `exports`, `version`, `description`, or `license` in `package.json`; `docs code` runs for `src/`, a handbook page, the check itself, or `exports`; the Site workflow (content, types, build) is not a required check. The framework examples run when the diff touches `examples/`, `src/runtime/`, `src/dialects/`, or a Frameworks page, in the pooler job of the suite workflow. The packed tarball is installed and checked (`package / tarball`) when the diff touches a path in `package.json` `files`, `src/`, `scripts/`, `packages/harness/`, or `files`, `bin`, or `exports` in `package.json`, and not for `docs/decisions/`. A pack-contract drift names `bun ./scripts/pack-contract.ts --update`. `package.json` and `bun.lock` are read by content, a `version` change starts only the site tests, and a path on no list starts every job (`scripts/ci-paths.ts`, `decision:an-optional-job-starts-only-for-what-can-change-its-result`). The `changes / filter` summary says why each job was skipped. No job builds `dist` for another: a job that needs it runs `bun run build`.

`Before release` is a manual workflow (`.github/workflows/after-merge.yml`, which keeps its file name because `release.yml` calls it by that path). It starts only by manual dispatch and never by itself: `gh workflow run "Before release" --ref <candidate>` or the Actions tab, whose ref defaults to `main`. It runs all five Postgres majors (15 through 19) with the full test matrix. Run it on the release candidate before the release pull request is approved. `release.yml` calls it again on the release commit (D331). A failure is a red run. No workflow opens an issue. That workflow still holds the full test matrix, the TypeScript 6 check (`bun run ts6:check`), type cost, attest, portable runtimes, the temporal matrix, package checks, Windows, the size report, the docs loop and Postgres 15 through 19, the tarball on those majors, and the lifecycle property on those majors. Release calls it as a reusable workflow (`workflow_call`) on the release commit, so a release runs all of that, then its own tag checks, pack-tracked, pack contract, and the tarball job on the packed file.

A Dependabot pull request is linted like any other. Its title starts with `chore(deps)`, and Dependabot still applies `type: chore` and `area: ci`.

## Project

The OKModel project has a Step field. The value is the plan id (`P64A`). Saved views are by status and a roadmap. Every item links the pull request that delivers it. The release job creates the GitHub Release from `changelog.md`.

## Merges

Squash only: the repository allows no merge commit and no rebase merge, and a ruleset on `main` requires `gate / check`, a pull request, and linear history. The branch does not have to be up to date with `main`, and it is deleted on merge. The repository setting that allows auto-merge is on, but an agent does not use it: enabling it is a GraphQL call and the agent proxy refuses it. A person merges, or an agent does on an explicit merge message that names the pull request and the reviewed head SHA (`AGENTS.md` § Merge flow, `decision:an-agent-merge-sends-the-title-and-an-empty-commit-message`). The squash commit takes the pull request title followed by `(#<n>)` and has no message body and no trailers (`AGENTS.md` § Commits); the pull request body is not copied into it.

## Files

- Issue forms in `.github/ISSUE_TEMPLATE/` apply the `type:` label. Add the `area:` label that matches the area you selected. A vulnerability is a private advisory, not an issue (`../SECURITY.md`).
- `.github/labeler.yml` maps `src/contracts`, `src/dialects`, `src/adapters`, `src/runtime`, `src/tooling`, `scripts/`, `.github/`, and `docs/` onto `area:` labels.
- `.github/dependabot.yml` groups GitHub Actions updates and npm updates, weekly. Commits and titles start with `chore(deps)`, and each pull request gets `type: chore` and `area: ci`.
- `.github/release.yml` groups generated release notes by the `type:` label. The release workflow still publishes the notes from `changelog.md`.
