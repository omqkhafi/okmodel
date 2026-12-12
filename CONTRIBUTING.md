# Contributing

OKModel is built one prompt at a time. Use Bun only (`bun`, `bunx`). Do not use npm, pnpm, yarn, or another package manager. The repository pins one Bun version in `.bun-version` (currently `1.4.4`). CI reads that file. `bun run verify:fast` prints a warning when the local Bun differs and still continues.

## Branches

Open one branch per change. Progress lives on the public GitHub project (D149); `docs/roadmap.md` is the design record, not the status board.

The title `type(scope): summary` is the only pull request requirement. The workflow sets `type:` from that title and `area:` from the scope when the scope is a known area, and from the changed paths otherwise. There is no milestone and no `Closes #N` line. See `docs/github.md`.

## Checks

Run `bun run verify:fast` once, push once, and stop. It checks format, lint, types, layers, purity, docs, and the readme, then runs `bun test --changed` against the merge-base with `origin/main` (Bun 1.4, the flag landed in 1.3.13). A docs-only diff passes with no tests. Do not poll CI, except the one check-run read that an explicit merge message calls for (`AGENTS.md` § Merge flow). Do not merge `main` into the branch unless the push is rejected for a real conflict. Do not push an empty commit.

Do not add notes under `## Unreleased` or bump `package.json` on a pull request. A release generates the notes from merged titles. A version change that is not a prerelease publish or a release fails the release-flow check, and so does a new changelog bullet. Correcting the text of an existing shipped note is allowed when `## Unreleased` stays unchanged.

When CI fails, read only `bun run ci:fail <pull request number>`. It prints the first failing job, the failing step, the last 60 log lines, and the one local command that reproduces it. Fix that, run `bun run verify:fast`, and push. After two failed rounds, stop and report.

`gate / check` is the required status. It always runs. A pull request runs format, lint, typecheck, the build, tests for the changed files (property tests at `OKM_PROPERTY_SCALE=0.25`), the runtime-entry size ceiling, and the title lint. Postgres 18 runs when the diff touches `src/dialects`, `src/adapters`, `src/runtime`, or `src/tooling/migrate`. A label does not start it. A diff that can change what a handbook program prints and does not start the suite runs the docs loop alone on Postgres 18. See `docs/github.md`.

`Before release` is a manual workflow (`.github/workflows/after-merge.yml`, which keeps its file name because `release.yml` calls it by that path). It starts only by manual dispatch and never by itself: `gh workflow run "Before release" --ref <candidate>` or the Actions tab, whose ref defaults to `main`. It runs all five Postgres majors (15 through 19) with the full test matrix. Run it on the release candidate before the release pull request is approved. `release.yml` calls it again on the release commit. A failure is a red run. No workflow opens an issue. A later run does not cancel the one already in progress.

`bun run check` is the full local suite. It is not how a pull request finishes.

`bun run db:up` starts the Postgres topology (one primary and two streaming replicas). Set `POSTGRES_VERSION` to a major. 15, 16, 17, 18, and 19 are tested. Another integer major runs with a one-line note. `bun run db:down` stops it and removes its data. Tests that need Postgres skip when Docker is not running, and fail when `REQUIRE_DOCKER=1`. `bun run test:postgres` runs every test file on that topology. A file that cannot run there is named, with the reason, in `scripts/postgres-suite.ts`. `bun run verify` runs that suite here, one version by default and every tested version with `--all`. CI remains the authority for a release. PostgreSQL 15 and later; tested on 15 to 19.

`bun run format` rewrites formatting. `bun run format:check` only reports it.

Every behavior change ships with a test. Repository checks that can fail have a fixture that proves the failure.

## Commits

The subject is `type(scope): summary`, the same shape as the pull request title (`docs/github.md`). A body is optional. When the change has one, group the lines under `Added:`, `Changed:`, `Fixed:`, or `Removed:`, each followed by `- ` bullets.

End the message with a `Signed-off-by:` trailer that carries your own name and email. `git commit -s` adds it. The sign-off is the DCO certificate of origin: you wrote the change, or you have the right to submit it under Apache-2.0. Do not sign off as someone else, and do not add a tool attribution line.

```
fix(scope): summary

Fixed:
- What was wrong and what changed

Signed-off-by: Your Name <you@example.com>
```

The maintainers' commits in this repository also end with `Co-authored-by: Ali Alnaghmoush <alialnaghmoush@gmail.com>`. Contributors do not add it.

## Toolchain

TypeScript 7 (`tsc`) typechecks the repository and emits declarations. Nothing in that typecheck uses the TypeScript compiler API. Type assertions live in `*.test-d.ts` files and use `expect-type`. `bun run type-cost` reads `tsc --extendedDiagnostics`, writes JSON, and fails when a D133 ceiling is exceeded. `@ark/attest` runs separately, in `packages/attest`, on `@typescript/typescript6` (`tsc6`), and is not part of `bun run check`. Lint goes through oxlint, including its type-aware rules. Format goes through oxfmt. The published package sets `sideEffects` to false. `bun run bundle-purity` fails when a runtime bundle contains an npm package or when `src/` imports the harness barrel.

## Releases

A pull request does not edit `changelog.md` and does not bump `package.json`. Finish the work, run `bun run verify:fast` once, push once, and stop. An agent does not merge on its own: it squash-merges one reviewed pull request only on an explicit merge message that names the number and the reviewed head SHA (`AGENTS.md` § Merge flow).

The repository skill `.agents/skills/okm-ship/SKILL.md` is for a release only:

- `bun run bump release` when preparing a release. An empty `## Unreleased` is filled from squash-merge subjects since the last `vX.Y.Z` tag, then promoted to `## vX.Y.Z — <date>`.
- `bun run bump next --publish` when preparing a prerelease. The version becomes `<next minor>-next.N`. The changelog stays as it is. Without `--publish` the command refuses.

`patch`, `minor`, `major`, and `--set` still promote the changelog. `--dry-run` prints the plan and writes nothing.

Merged titles use `type(scope): summary`.

| Title                                             | Changelog group           |
| ------------------------------------------------- | ------------------------- |
| `feat`                                            | `### ✨ Added`            |
| `fix`                                             | `### 🐛 Fixed`            |
| `perf`, `refactor`                                | `### ♻️ Changed`          |
| `security`                                        | `### 🔒 Security`         |
| `type(scope)!:` or a `BREAKING CHANGE:` body line | `### 💥 Breaking Changes` |
| `docs`, `test`, `chore`                           | omitted                   |

A group with eight or more bullets gains `####` headings in this order: `contracts`, `dialects`, `adapters`, `runtime`, `tooling`, `docs`. Hand-written bullets already under `## Unreleased` are kept. The generator fills the section only when it has none.

After that pull request is merged, one `workflow_dispatch` of `release.yml` publishes it: `gh workflow run release.yml -f version=X`, or `/release X` in Claude Code. No tag is pushed and no one approves a staged package. A maintainer runs it. `docs/release.md` has the steps. "Cut release X" authorizes an agent to run only `/release X`. It does not authorize `npm publish`, `git tag`, a tag push, or `bun run bump release`.

Do not append a changelog bullet on a feature pull request, run `bun run bump next` to mark a pull request as shipped, or update the pack snapshot as pull-request bookkeeping unless the packed file list deliberately changes.
