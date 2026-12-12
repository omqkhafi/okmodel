---
name: okm-ship
description: >-
  Prepares and dispatches an OKModel release. Do not run it after an ordinary
  pull request. `bun run bump release` fills an empty ## Unreleased from merged
  pull request titles and promotes it. `bun run bump next --publish` prepares a
  prerelease and does not touch the changelog. `/release X` dispatches the
  Release workflow once the version is on main. Use when the user asks to cut a
  release or a prerelease, not when finishing a feature, fix, or refactor.
metadata:
  internal: true
---

# OKM Ship — release only

A pull request does not edit `changelog.md` and does not bump `package.json`. Finish the work, run `bun run verify:fast` once, push once, and stop. An agent does not merge on its own: it squash-merges one reviewed pull request only on an explicit merge message that names the number and the reviewed head SHA (`AGENTS.md` § Merge flow).

## When to run

- `bun run bump release` when preparing the release. An empty `## Unreleased` is filled from squash-merge subjects since the last `vX.Y.Z` tag, then promoted to `## vX.Y.Z — <date>`. From a bare version, name the next patch or minor: `bun run bump release 0.10.4`. A fresh clone has no tags: run `git fetch --tags` first, or the command stops before writing.
- `bun run bump next --publish` when preparing a prerelease. The version becomes `<next minor>-next.N`. The changelog stays as it is. Without `--publish` the command refuses.

`patch`, `minor`, `major`, and `--set` still promote the changelog. `--dry-run` prints the plan and writes nothing.

## The dispatch

Those commands change `package.json` and `changelog.md` in a pull request. After that pull request is merged, one dispatch does the rest: `/release X`. It checks that `origin/main` has version X and a `## vX` section, runs `gh workflow run release.yml -f version=X`, and follows the run with `gh run watch`. The workflow checks the guard, builds once, runs Before release and the tarball matrix, publishes on the npm `next` tag, verifies the published copy, then moves `latest` (a stable version only) and creates the GitHub Release, which creates the tag at the release commit.

"Cut release X" authorizes `/release X` and nothing more. Never run `npm publish`, `npm dist-tag`, `git tag`, a tag push, or `bun run bump release` to finish a release. On a failed run, open the Actions tab, choose Re-run failed jobs, and report. Stop on a 403 or 404 from the dispatch and tell Ali.

## Notes the release writes

Merged titles use `type(scope): summary`.

| Title | Changelog group |
| --- | --- |
| `feat` | `### ✨ Added` |
| `fix` | `### 🐛 Fixed` |
| `perf`, `refactor` | `### ♻️ Changed` |
| `security` | `### 🔒 Security` |
| `type(scope)!:` or a `BREAKING CHANGE:` body line | `### 💥 Breaking Changes` |
| `docs`, `test`, `chore` | omitted |

A group with eight or more bullets gains `####` headings in this order: `contracts`, `dialects`, `adapters`, `runtime`, `tooling`, `docs`.

Hand-written bullets already under `## Unreleased` are kept. The generator fills the section only when it has none.

## Do not

- Tag, publish, or push a tag by hand. The workflow does.
- Append a changelog bullet on a feature pull request.
- Run `bun run bump next` to mark a pull request as shipped.
- Update `tests/fixtures/pack-contract.snap.json` as pull-request bookkeeping. The pack snapshot and the full size report run in Before release.
