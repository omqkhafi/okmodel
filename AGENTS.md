# OKModel repository rules

Operational rules for an agent in this repository. The rules in force are [docs/rules.md](docs/rules.md). Decisions are one file each under `docs/decisions/`. Start at [docs/decisions/INDEX.md](docs/decisions/INDEX.md), which `bun run docs:check` generates and git does not track. `CLAUDE.md` imports this file.

## Commands

Use Bun only. The version is `.bun-version`.

- `bun test tests/<name>.test.ts` runs one file.
- `bun run verify:fast` once, then push once. It checks format, lint, typecheck, layers, purity, docs, and the readme, then runs `bun test --changed` against the merge-base with `origin/main`.
- `bun run db:up` and `bun run db:down` start and stop the Postgres topology. `POSTGRES_VERSION` selects a major (default 17). Tested majors are 15, 16, 17, 18, and 19. Leave `OKM_PRIMARY_PORT=55432`, `OKM_REPLICA_A_PORT=55433`, and `OKM_REPLICA_B_PORT=55434` set when those ports are already in use. The primary URL is `postgres://okm:okm@127.0.0.1:55432/okm`.
- A Postgres test is `REQUIRE_DOCKER=1 bun test tests/<name>-pg.test.ts` with the topology up. Run the parent test for a worker. The parent spawns `bun tests/<name>.worker.ts`.
- `bun ./scripts/packed-check.ts` (after `bun run build`) installs the packed tarball into a scratch project and runs `okm --version`, `generate init`, `dev`, and `driver test pglite` from it, the way `package / contract` does on every pull request. It needs no database and takes about two minutes.
- `bun run decision -- <id>` prints one decision, by `D###` or by slug. `bun run decisions:index` writes the index.
- A new decision is `docs/decisions/<slug>.md` with no number: the title in kebab-case, at most 60 characters, the same slug in the heading. D1 to D380 keep their numbers and are cited as `D###`. Cite a slug decision as `decision:<slug>` in docs, code comments, and tests. `bun run docs:check` fails on a duplicate slug and on a citation with no file.

Shards are dealt by measured time, not by name. `tests/fixtures/ci-timings/postgres.json` (the Postgres suite) and `changed.json` (`test / changed`) hold per-file milliseconds in Bun's `--timings` format. A file with no entry weighs the median and is listed in the job summary. `bun ./scripts/ci-shard-timings.ts refresh postgres --run <run id>` rewrites a file from the logs of finished CI runs (`refresh changed --run <Before release run id>` for the other); read the diff and commit it with the change that moved the times. `bun ./scripts/ci-shard-proof.ts --against origin/main` proves every Postgres file is on exactly one shard and the same files run as on that ref, and `--changed <ref>` proves the same for `test / changed`.

The cross-cutting tests (`bun ./scripts/ci-test-groups.ts package`) run on every pull request, not only when a change touches what they import.
A change to public exports, `site/vercel.json`, or package files updates their snapshots in the same pull request.

Do not run `bun run check` to finish a pull request. `gate / check` is the required status. Do not poll CI unless the prompt says to wait. Do not merge `main` unless the push is rejected for a real conflict. Do not push an empty commit.

## Cost per public entry

Run these after `bun run build`. They read `dist` and need no database.

- `bun ./scripts/entry-cost.ts` runs the four gates in about four seconds: the file set of every `package.json` export, the forbidden modules (`tests/fixtures/entry-cost/forbidden-modules.txt`, with today's violations in `known-violations.txt`), the featureless-app load list on Node and on Bun, and the dialect-free runtime files. CI runs it as `tests/package.entry-cost.test.ts` in the cross-cutting step of `test / changed`.
- `bun ./scripts/entry-cost.ts update` rewrites `entries.txt`, `featureless-node.txt`, `featureless-bun.txt`, and `dialect-free.txt` in that folder. Read the diff: a gained file is a decision, not noise. It never writes the forbidden-module rules or the known violations. A person edits those.
- A file that leaves an entry's closure or a featureless load list fails with "baseline is stale, run bun ./scripts/entry-cost.ts update", so a committed baseline always equals `dist` and cannot loosen silently. Bytes stay report-only.
- `bun ./scripts/entry-cost.ts report` prints the per-entry table against the baseline, the violations, the load lists, and the single-file bundle with the modules it inlines. `worklist [--top N] [--min-kb N] [--all]` prints the import edges that bring 40 KB or more. Neither is committed and neither fails.
- `bun ./packages/bench/src/first-call.ts` prints what the first call of each lazy `import()` costs, from `dist` on Bun with a stub driver and no database: files and bytes added, cold, loaded, and warm time over 20 fresh processes per row, and the hot path of the typed calls. `audit` lists every dynamic `import()` under `src/runtime`, `src/adapters`, and `src/dialects` with the scenario that measures it. `hot` prints the hot path alone. It reports and never fails. Timings are one machine and indicative.

## Fail-fast loop

- After a failure rerun only the failing file or test, with `--bail`. Run the whole scoped set once, at the end.
- `bun run test:resume [bun test args]` runs the files that failed last time first, then only what changed since the last full green run. A resume pass records nothing.
- `OKM_DOCS_FAILED=1` reruns only the docs programs that failed last time. Passed docs programs are cached per major in `.cache/docs-loop/`; any change to `src/`, `packages/harness/`, or the loop drops them all. `postgres-suite.ts --failed` reruns the recorded failures of that major and shard.
- The pass before a push is uncached: `bun run test:resume --all`, `OKM_DOCS_CACHE=0`, and the Postgres suite without `--failed`. CI is the authority and never reads these caches.
- Postgres majors share a compose project, container names, and fixed ports. Test 15, 17, and 19 one after another, not at the same time.

## Merge flow

Agents never merge and never tag. Never publish, and never run `bun run bump release` or `bun run bump next --publish`, unless the prompt says so. Do not call the auto-merge API.

A release is one `workflow_dispatch` of `release.yml`. The prompt "cut release X" authorizes only `/release X` (`.claude/commands/release.md`): that command dispatches the workflow and follows the run. It does not authorize `npm publish`, `npm dist-tag`, `git tag`, a tag push, or `bun run bump release`. The workflow tags the release commit, publishes on the `next` dist-tag, verifies, moves `latest`, and creates the GitHub Release. A failed run is re-run from the Actions tab (Re-run failed jobs). Report it and stop.

A pull request has no issue, no milestone, and no `Closes #N` line. One `type:` label and at least one `area:` label. Do not add `needs: postgres` unless a Postgres test is touched. That label does not start the suite. A pull request runs Postgres 18 when the diff touches `src/dialects`, `src/adapters`, `src/runtime`, or `src/tooling/migrate`. A diff that touches a handbook page, the docs loop, or other `src/` code runs the docs loop alone on Postgres 18 (`docs loop / 18`), unless the suite already runs it.

Do not edit `changelog.md` or bump the version on a pull request.

## Workflow files

Edit a workflow only when the prompt allows it, or when a workflow bug blocks CI. That fix is the smallest change, its own commit, and named in the first line of the report.

## Quality

Every change ends with a quality pass on what you touched and its direct neighbors: one place for each rule, and the dead path from that step removed. Self-review against `docs/rules.md` before the report.

## Cursor Cloud

The image installs the Bun version from `.bun-version`. `site/` is not a workspace. Install it with `bun install --cwd site --frozen-lockfile`.

Boot starts Docker, then `bun run db:up` with the ports in Commands. The docs site listens on port 3333. If `docker info` fails, run `sudo service docker start`.

## Claude Code Cloud

- `gh` reaches GitHub through a proxy for this repository's REST API. GraphQL is refused, so `gh pr list`, `gh issue list`, and `gh project` fail. Use `gh api repos/omqkhafi/okmodel/...`.
- `sudo service docker start` does not start the daemon. Run `sudo dockerd` in the background, wait for `docker info`, then `bun run db:up` with the ports in Commands.
- A foreground command moves to the background after 2 minutes.

## Commits

Every commit message ends with exactly these two trailers and nothing else.

```
Signed-off-by: Omq Khafi <omqkhafi@gmail.com>
Co-authored-by: Ali Alnaghmoush <alialnaghmoush@gmail.com>
```
