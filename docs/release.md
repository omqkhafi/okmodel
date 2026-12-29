# Release

One `workflow_dispatch` of the Release workflow runs the whole release: the guard, the build, the Postgres gate, the npm publish, the check of the published copy, `latest`, the GitHub Release, and the tag. A push, a tag push, and a pull request do not start it. Nobody approves a staged package and nobody pushes a tag.

```sh
gh workflow run release.yml --ref main -f version=0.11.3
```

Release prep also refreshes the stored performance baselines in the release pull request, on the pinned Bun, after `bun run build`:

```sh
bun ./scripts/entry-cost.ts update
```

It rewrites `entries.txt`, `featureless-node.txt`, `featureless-bun.txt`, and `dialect-free.txt` under `tests/fixtures/entry-cost/`. Read the diff: a gained file is a decision. A pull request only reports against these files, so a stale one never blocks a merge or a release (`PERF.md`). The size baselines are refreshed from the same build (`docs/size.md`).

`/release 0.11.3` in Claude Code checks that `origin/main` has the version and the changelog section, runs that dispatch, and follows the run. The inputs are `version` (`X.Y.Z` or `X.Y.Z-pre.N`, required) and `dry_run` (default false). `package.json` on `main` already says the version, and a stable version already has its `## v` section in `changelog.md`: `bun run bump release` and its pull request come first. `github.sha` is the release commit for the whole run. Every job checks it out and nothing reads `main` again.

## Guard

The first job, `tag / version`, fails before anything builds when any of these is wrong. It lists every refusal that applies.

- the ref is not `refs/heads/main`
- `package.json` at `github.sha` is not the input version
- a stable version has no non-empty `## v` section in `changelog.md` (a prerelease skips this)
- the tag `v` plus the version already exists
- the version is already on npm
- a stable version is not newer than the registry's `latest` (a prerelease skips this)

The rules are pure functions in `scripts/release-ref.ts`. A dry run applies all of them.

## Gate

After the guard, the build job packs once and records the tarball's sha256 and file list. It runs the tracked-file pack check (`scripts/pack-tracked.ts --release`) and the pack snapshot (`scripts/pack-contract.ts`). The Before release workflow runs as a reusable call (`after-merge.yml` has `workflow_dispatch` and `workflow_call`). It covers the suite on every tested major, the package checks, lifecycle, and the examples. The composition cases are files of the suite. The tarball job then installs that one packed file in a fresh directory and runs the README and the quickstart on every tested major (`tarball_artifact: release-tarball`). PostgreSQL 15 and later; tested on 15 to 19. The suite deals the same test files across six shards per major (`s1` to `s6`), longest file first by measured time. Each shard starts its own database. The pgbouncer proof runs beside the shards, not after them. A pull request runs Postgres 18 only, and only when the diff touches `src/dialects`, `src/adapters`, `src/runtime`, or `src/tooling/migrate`. It does not run the tarball. `bun run verify` runs the suite on this machine for one version, or every tested major with `--all`. CI is the authority for a release. PGlite and the in-process wire server stay in `bun run check`. Two releases cannot run at the same time (`concurrency: release`, no cancel). Third-party actions are pinned by commit SHA. Dependabot opens weekly pull requests for those actions.

`gate / passed` needs Before release and the tarball job. A dry run stops here.

## Publish

npm needs a trusted publisher for `okmodel`: repository `omqkhafi/okmodel`, workflow filename `release.yml`, environment `release`. The publisher is allowed to `npm publish` and `npm dist-tag`. No token is stored in the repository, and the scripts refuse `NPM_TOKEN` and `NODE_AUTH_TOKEN`. `bun publish` is not used: it has no OIDC exchange and no provenance. The `release` environment has no reviewers and allows the branch `main`.

`publish / npm` has `id-token: write` and `contents: read`. It installs Node 22.14 and npm 11.21.0 (the first npm that runs `npm dist-tag` under trusted publishing) and publishes the tested tarball. Every version, stable or not, goes on the `next` dist-tag:

```sh
npm publish ./packed/okmodel.tgz --access public --provenance --tag next
```

`scripts/publish-npm.ts` reads the version from the tarball and refuses one that is not the version of the run. When the registry already has that version, a re-run of this job skips the publish and the verify job judges the copy.

## Verify

`verify / published` downloads the release record and runs `scripts/verify-release.ts` with `--recorded`, `--commit` (the release commit, since the tag does not exist yet), and `--wait`. The registry can answer E404 for seconds after a publish, so the job asks again every 15 seconds for up to 10 minutes and prints each attempt with what the registry returned. It then fails when the sha256 or the file list differs from the record, when the tarball's `package.json` version differs, or when a required file is missing, a forbidden file is packed, or a public declaration differs from the pack-contract snapshot on the release commit. The release commit must be an ancestor of `origin/main`. `npm audit signatures` must report a verified attestation, and that read polls the same way. That is the provenance check. `npm view --json` shows the predicate type and does not verify the signature.

## Promote

`promote / latest` has `id-token: write` and `contents: write`. For a stable version it runs `npm dist-tag add okmodel@X latest` and checks that `latest` reads X. For every version it then creates the GitHub Release with `gh release create vX --target "$GITHUB_SHA"`, which creates the tag at the release commit, and checks that the tag peels to that commit. A stable release carries the body of its `## v` section. A prerelease never moves `latest`, is a GitHub prerelease, and carries one line. A failed promote leaves the version on `next` and `latest` unchanged, or at X when only the GitHub Release failed. The job summary says which. No job pushes a commit to `main`.

## Resume

A failure is a red run. Open the Actions tab and choose Re-run failed jobs. Jobs that passed do not run again, and the promote and publish steps accept what an earlier try left. Artifacts live for 7 days. A full re-run of the workflow is refused by the guard once the tag or the npm version exists.

## Pack and provenance

`scripts/pack-tracked.ts --release` runs in the build job, before the tarball is uploaded. It refuses a dirty worktree (including untracked files) and any packed path outside `dist/` that git does not track. `scripts/pack-contract.ts` runs in that job and in Before release (`package / checks`). It runs `bunx npm@11.15.0 pack --dry-run --json`. The snapshot records the `exports` map, `bin`, `main`, and the sha256 of each public declaration. It does not record internal chunk names, chunk counts, or generated error pages. `bin` and `main` are the paths in `package.json`. The snapshot does not pin the contents of bin or main. A missing required file or a forbidden file fails without `--update`. It also fails when `package.json` sets `preinstall`, `install`, `postinstall`, or `prepare`, when `dependencies`, `optionalDependencies`, `bundleDependencies`, or `bundledDependencies` is not empty, when a peer dependency is not optional, or when the `files` allowlist is missing. Update the snapshot with `bun ./scripts/pack-contract.ts --update` and commit it when the public surface changes. `bun pm pack` writes no `gitHead`, so the commit is not in the tarball. The tarball job tests the uploaded file. Publish uploads that same file.

`scripts/npm-smoke.ts` is a hand check. After the release, it installs `okmodel` at that version from npm in a fresh directory and runs the README quickstart against Postgres 17. It fails when the version or its provenance attestation is missing. `npm view` only returns the predicate type. The script then reads the document at `dist.attestations.url` and fails when the SLSA statement's `gitCommit` (`resolvedDependencies[].digest.gitCommit`) is not the release commit. A different SHA fails immediately. npm can return from a publish while the version is still processing. The script asks again at most 31 times, 30 seconds apart, and each install runs `bun add --no-cache` so a manifest cached before the version existed is not reused. Set `RELEASE_COMMIT` to the full SHA of the release commit. The workflow does not run it.

Provenance is the npm attestation that GitHub Actions built the tarball. The publish job sets `permissions.id-token` to `write` so npm can attach it. The signed statement records the commit the runner built.

The build job packs once (`bun pm pack`). It writes that tarball's sha256 and file list to `release-record.json`, prints the sha256 in the job summary, and uploads the tarball and the record. Publish uploads that same tarball. The verify job compares the registry copy with the record.

A hand run without `--recorded` still checks the version, the snapshot, the tag, and the attestation. It also packs the tag (or the commit given with `--commit`) and prints whether that rebuild matches the published tarball. That line is a warning and does not fail the run. A rebuild is not byte-stable across machines, and this repository does not claim reproducible builds. `inform / pack` in Before release prints a same-runner double pack and a hand check of published 0.9.1. That job is not a pull request slice.

```sh
bun ./scripts/verify-release.ts 0.10.0 --recorded release-record.json
```

## Dry run

```sh
gh workflow run release.yml --ref main -f version=0.11.3 -f dry_run=true
```

A dry run applies the guard, builds, and runs the gate. It does not publish, verify, or promote. Before dispatching, from the release candidate:

```sh
bun run build
bun pm pack
bun run publish:dry
bun run publint
bun run attw
```

`publint` and `attw` pack the tarball themselves. `bun run check` runs both.

## Site

The production site changes only after a release is published. A push to `main` does not deploy it. The Vercel production branch is `release`. Set that in the Vercel project under Settings, Environments, Production, Branch Tracking. `site/vercel.json` sets `git.deploymentEnabled` to `{ "**": false, "release": true }`, so a push deploys only on `release`, and a forgotten production-branch setting still does not publish `main`. A branch that matches several rules deploys when one of them is true. The pattern is `**` because `*` does not match a branch name with a slash. A pull request gets no preview deployment. Look at a site change with `bun run site:build`, then `bun run start` in `site/`.

`.github/workflows/deploy-vercel.yml` starts when the Release workflow completes with success, so a stable release deploys the site by itself. It takes the commit that Release built (`head_sha`), reads the `package.json` version there, and requires the tag `v<version>` to point at that commit. A tag on another commit fails the job. A dry run creates no tag, and a prerelease is not deployed: in both the job passes without moving `release`, and its summary says why. A failed Release skips the job.

To redeploy a tag, start the workflow by hand from `main`:

```sh
gh workflow run deploy-vercel.yml --ref main -f tag=v0.11.3
```

The tag must exist and be `v` plus the `package.json` version at its commit, and the version must be a release (`X.Y.Z`). A prerelease is refused.

The job checks the tag, then moves `release` to that commit. The first push creates the branch. Vercel builds `release` because that branch is production. The job then fetches the origin declared in `site/lib/site-identity.ts` (`https://okm.omqkhafi.dev`) until the page contains the released version. The pauses grow from 10 seconds to 60 seconds, and the wait stops at 12 minutes. The job fails if the version does not show up. The fetch does not use a token, so the production site has to answer without deployment protection.

A manual run takes the same `tag` input and does the same move. It has no target. It updates the production site.

To rehearse, deploy a tag from your machine with the Vercel CLI. Without `--prod` it is a preview deployment, and the production site does not change. A push to a rehearsal branch deploys nothing, and never push a rehearsal to `release`. Run it from the root of the checkout, because the site build reads files outside `site/`. `vercel link` asks for the existing project.

```sh
git worktree add --detach ../okmodel-rehearsal v0.11.3
cd ../okmodel-rehearsal
vercel link
vercel deploy
```

The Vercel project is already linked to this GitHub repository. The workflow stores no Vercel token.
