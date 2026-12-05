---
description: Release X with one Release workflow dispatch
argument-hint: <version>
allowed-tools: Bash(git fetch:*), Bash(git show:*), Bash(gh workflow run:*), Bash(gh run list:*), Bash(gh run watch:*), Bash(gh run view:*)
---

Release `$ARGUMENTS`. This command dispatches the Release workflow and nothing else. Do not run `npm publish`, `git tag`, a tag push, or `bun run bump release`. The workflow tags, publishes, and promotes.

1. `$ARGUMENTS` must be `X.Y.Z` or `X.Y.Z-pre.N`. Otherwise stop and say so.
2. `git fetch origin main`. `git show origin/main:package.json` must have `"version": "X"`. For a stable `X`, `git show origin/main:changelog.md` must have a `## vX` heading with text under it. If either is missing, stop and tell Ali that the release pull request is not merged yet. Do not edit either file.
3. `gh workflow run release.yml --ref main -f version=X`. On a 403 or 404, stop and tell Ali. Do not look for another route.
4. Find the run: `gh run list --workflow release.yml --limit 1 --json databaseId,status,url`. Follow it with `gh run watch <id> --exit-status`.
5. Report the result and the run URL. On a failure, name the failed job and tell Ali: open the Actions tab and choose Re-run failed jobs. The run is the resume path. Do not dispatch again: the guard refuses a version whose tag or npm version already exists.

A failed `promote / latest` leaves the version on the npm `next` tag and `latest` unchanged. The job summary says which.
