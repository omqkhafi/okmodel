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

A pull request update starts one Actions run, `CI`. `label / paths` adds `area:` from the changed files and `type:` from the title (`scripts/pr-labels.ts`). `lint / pull request` checks the title and nothing else (`scripts/pr-lint.ts`). A title edit starts `CI` again and `pr-meta.yml`. `pr-meta.yml` runs those two scripts from the base branch. A body edit does not replace `gate / check`; that job repeats the last conclusion for the commit. A label added with `GITHUB_TOKEN` does not start another workflow.

`gate / check` is the required status. It runs after success or failure (`if: always() && !cancelled()`). A cancelled workflow does not record a failed gate. It needs format, lint, typecheck, the build, tests for files changed since the merge base, the size report, the title lint, and the path labels. Postgres 18 runs the suite files the diff can affect (`decision:pull-requests-run-the-postgres-files-they-can-affect`): a file that changed, or whose imports and named repository paths reach a changed file. A change to the harness, shared fixtures, dependencies, compiler settings, workflows, or the suite runner runs every file. Suite files are those whose imports reach the Postgres gate (`REQUIRE_DOCKER`); every file, those included, runs in the `test / <group>` jobs of Before release. Shards are dealt by measured time, about five minutes each, up to six, and an empty selection starts none. The driver floor and pooler jobs run when the diff touches `src/dialects`, `src/adapters`, `src/runtime`, or `src/tooling/migrate`, runs every file, or selects a pooler file. A skipped suite is a pass only when nothing is selected. A failure still fails. The whole Postgres 18 suite also runs on every push to `main` (`postgres-main.yml`), outside the gate. A diff whose selection does not hold the docs loop and that touches a handbook page under `site/content/docs/`, the docs loop and what it imports, `packages/harness/`, any other path under `src/`, `package.json`, or the lockfile starts the docs loop (`tests/docs-examples-pg.test.ts`) alone on Postgres 18, as `docs loop / 18`. `scripts/ci-paths.ts` holds the list, taken from the loop's own result cache. A selection that holds the loop does not start it again, because a shard runs it. Site tests run inside the gate when the diff touches `src/tooling` or `src/dialects`, because that is where CLI output is produced. The Site workflow is not a required check. The pack contract runs inside the gate when the diff touches a path in `package.json` `files` (`docs`, `schemas`, `skills`, `README.md`, `LICENSE`, or `dist`), a root README, LICENSE, LICENCE, CHANGELOG, CHANGES, or HISTORY name, or `src/`, `scripts/`, or `package.json`, and a drift names `bun ./scripts/pack-contract.ts --update`. One job builds `dist` and uploads it. The suite and the pack contract download it.

`Before release` is a manual workflow (`.github/workflows/after-merge.yml`, which keeps its file name because `release.yml` calls it by that path). It starts only by manual dispatch and never by itself: `gh workflow run "Before release" --ref <candidate>` or the Actions tab, whose ref defaults to `main`. It runs all five Postgres majors (15 through 19) with the full test matrix. Run it on the release candidate before the release pull request is approved. `release.yml` calls it again on the release commit (`decision:pull-requests-run-the-postgres-files-they-can-affect`). A failure is a red run. No workflow opens an issue. That workflow still holds the full test matrix, the TypeScript 6 check (`bun run ts6:check`), type cost, attest, portable runtimes, the temporal matrix, package checks, Windows, the size report, Postgres 15 through 19, the tarball on those majors, and the lifecycle property on those majors. Release calls it as a reusable workflow (`workflow_call`) on the release commit, so a release runs all of that, then its own tag checks, pack-tracked, pack contract, and the tarball job on the packed file.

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
