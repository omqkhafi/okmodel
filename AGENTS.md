# OKModel repository rules

Operational rules for an agent in this repository. The rules in force are [docs/rules.md](docs/rules.md). Decisions are one file each under `docs/decisions/`. Start at [docs/decisions/INDEX.md](docs/decisions/INDEX.md), which `bun run docs:check` generates and git does not track. `CLAUDE.md` imports this file.

## Commands

Use Bun only. The version is `.bun-version`.

- `bun test tests/<name>.test.ts` runs one file.
- `bun run test:affected` runs what CI would run for the diff, and prints the table first: the areas the diff touches, why each is on, and what does not run (`--list` runs nothing, `--no-pg` skips Postgres, `--full` is the `ci: full` label). Run it, or `pr:check` which includes it, and nothing wider before a pull request.
- `bun run verify:fast` once, then push once. It checks format, lint, typecheck, layers, purity, docs, and the readme, then runs `bun run test:affected --no-pg`.
- `scripts/ci-areas.ts` says which tests a source file runs: an area names the `src` paths it owns and its test files. A new test file goes in the area it is about, and a new source file in the `owns` of an area or in `HUBS`; `bun ./scripts/ci-areas.ts` (a `static` step) fails until it does.
- The docs loop is `REQUIRE_DOCKER=1 bun test tests/docs-examples-pg.test.ts` with the topology up; `postgres-suite.ts` leaves it out. `OKM_DOCS_PAGE` limits the pages and `OKM_DOCS_SHARD=i/2` takes half of the programs. The programs run in `OKM_DOCS_WORKERS` processes, by default the CPU count up to 4. A test runs `okm` with `runOkm` (`tests/okm-run.ts`), in its own process, and spawns the bin only when the process is what it proves.
- `bun run db:up` and `bun run db:down` start and stop the Postgres topology. `POSTGRES_VERSION` selects a major (default 17). Tested majors are 15, 16, 17, 18, and 19. Leave `OKM_PRIMARY_PORT=55432`, `OKM_REPLICA_A_PORT=55433`, and `OKM_REPLICA_B_PORT=55434` set when those ports are already in use. The primary URL is `postgres://okm:okm@127.0.0.1:55432/okm`.
- A Postgres test is `REQUIRE_DOCKER=1 bun test tests/<name>-pg.test.ts` with the topology up. Run the parent test for a worker. The parent spawns `bun tests/<name>.worker.ts`.
- `bun ./scripts/packed-check.ts` (after `bun run build`) installs the packed tarball into a scratch project and runs `okm --version`, `generate init`, `dev`, and `driver test pglite` from it, the way `package / tarball` does on a pull request that can change the packed build. It needs no database and takes about two minutes.
- `bun run decision -- <id>` prints one decision, by `D###` or by slug. `bun run decisions:index` writes the index.
- A new decision is `docs/decisions/<slug>.md` with no number: the title in kebab-case, at most 60 characters, the same slug in the heading. D1 to D380 keep their numbers and are cited as `D###`. Cite a slug decision as `decision:<slug>` in docs, code comments, and tests. `bun run docs:check` fails on a duplicate slug and on a citation with no file.
- `bun ./scripts/repeat-shard.ts <test file> --runs 20` repeats a Postgres test with the files of its CI shard, `--alone` by itself, `--fresh` on a new topology each run (it deletes the local data). Use it on a test that fails only in `suite / *`. It is manual, not a CI job.

A Postgres suite shard runs its files with `bun test --parallel=2`, then the files in `scripts/postgres-serial-lane.ts` one at a time (`decision:suite-shards-run-files-in-parallel-with-a-serial-lane`). A file that fails only in `suite / *`, and passes alone, shares something with the files beside it: fix the sharing, or add it to the lane with the reason. `postgres / 18` on a pull request follows the same lane rules, and `test / selected` runs with `--parallel` and no lane.

A test limits each read of `pg_stat_activity`, `pg_locks`, replication, or roles to its own database, role, application name, or pid; one that reads the oldest running transaction goes in the lane. `scripts/cluster-reads.ts` refuses the rest, in `tests/package.cluster-reads.test.ts`.

Shards are dealt by measured time, not by name. `tests/fixtures/ci-timings/postgres.json` (the Postgres suite) and `changed.json` (`test / selected`) hold per-file milliseconds in Bun's `--timings` format. A file with no entry weighs the median and is listed in the job summary. `bun ./scripts/ci-shard-timings.ts refresh postgres --run <run id>` rewrites a file from the `okm-timings:` lines in the logs of finished CI runs (`refresh changed --run <Before release run id>` for the other); read the diff and commit it with the change that moved the times. `bun ./scripts/ci-shard-proof.ts --against origin/main` proves every Postgres file is on exactly one shard and the same files run as on that ref.

CI runs every static check, the typecheck, the build, the size and entry-cost reports, and the pack contract in one job, `static`, and every step runs after an earlier one failed. No job builds `dist` for another. An edit of the title or body runs only the title lint and title label, and `gate / check` takes every other result from the last full run of the commit (`decision:ci-runs-one-static-job-and-a-title-edit-runs-no-tests`, `decision:a-pull-request-runs-the-areas-it-touches`). Every `bun test` in a workflow passes `--timeout 30000`: Bun 1.5.0 does not read a `timeout` under `[test]` in `bunfig.toml`.

The cross-cutting tests (`bun ./scripts/ci-test-groups.ts package`) run on every pull request that changes code, scripts, or the manifests, not only when a change touches what they import.
A change to public exports, `site/vercel.json`, or package files updates their snapshots in the same pull request.

Do not run `bun run check` to finish a pull request. `gate / check` is the required status. Do not poll CI unless the prompt says to wait, except the one read of the check runs that a merge message calls for (see Merge flow). Do not merge `main` unless the push is rejected for a real conflict. Do not push an empty commit.

## Cost per public entry

Run these after `bun run build`. They read `dist` and need no database.

- `bun ./scripts/entry-cost.ts` runs the gates in about four seconds. Two block: a runtime entry that reaches a forbidden module (`tests/fixtures/entry-cost/forbidden-modules.txt`, with today's violations in `known-violations.txt`), and a dialect-free runtime file that gains a path to a dialect. Everything else compares with a stored baseline (the file set of every `package.json` export, the featureless-app load list on Node and on Bun, `dialect-free.txt`) and only reports: it is printed as a drift table and never fails (`decision:baselines-report-and-only-absolute-and-purity-gates-block`). CI runs it as `tests/package.entry-cost.test.ts` in `test / selected` with the cross-cutting tests, and `bun ./scripts/entry-cost.ts summary` writes the report to the job summary of `static`.
- `bun ./scripts/entry-cost.ts update` rewrites `entries.txt`, `featureless-node.txt`, `featureless-bun.txt`, and `dialect-free.txt` in that folder. It runs at release prep (`.claude/commands/release.md`), not in a feature pull request. Read the diff: a gained file is a decision, not noise. It never writes the forbidden-module rules or the known violations. A person edits those.
- A file that leaves an entry's closure or a featureless load list is drift: the report says "baseline is stale, run bun ./scripts/entry-cost.ts update" and the check passes. Bytes stay report-only.
- `bun ./scripts/entry-cost.ts report` prints the per-entry table against the baseline, the violations, the load lists, and the single-file bundle with the modules it inlines. `worklist [--top N] [--min-kb N] [--all]` prints the import edges that bring 40 KB or more. Neither is committed and neither fails.
- `bun ./packages/bench/src/first-call.ts` prints what the first call of each lazy `import()` costs, from `dist` on Bun with a stub driver and no database: files and bytes added, cold, loaded, and warm time over 20 fresh processes per row, and the hot path of the typed calls. `audit` lists every dynamic `import()` under `src/runtime`, `src/adapters`, and `src/dialects` with the scenario that measures it. `hot` prints the hot path alone. It reports and never fails. Timings are one machine and indicative.

## Code rules

- A dynamic `import()` keeps its promise in a module-level `let`, `(x ??= import("./m.js"))`, because Bun can run the callbacks of two `import()`s of one module out of order; `bun run import-once` refuses any other form unless the line, or the one above, has `// import-once: allow <reason>` for a one-shot site.

## Performance

`PERF.md` lists the hot paths, the bench suite for each, and what blocks and what reports. Run the `perf-review` skill (`.claude/skills/perf-review`) on a pull request that touches `src/`. Run the `perf-bench` skill for any claim that something is faster or slower, and never write a speed claim without a measurement. Put the numbers that matter (timing with its spread, and bytes, modules, or round trips) in the pull request body under Measurements. A timing is never asserted in a test.

## Fail-fast loop

- After a failure rerun only the failing file or test, with `--bail`. Run the whole scoped set once, at the end.
- `bun run test:resume [bun test args]` runs the files that failed last time first, then only what changed since the last full green run. A resume pass records nothing.
- `OKM_DOCS_FAILED=1` reruns only the docs programs that failed last time. Passed docs programs are cached per major in `.cache/docs-loop/`; any change to `src/`, `packages/harness/`, or the loop drops them all. `postgres-suite.ts --failed` reruns the recorded failures of that major and shard.
- The pass before a push is uncached: `bun run test:resume --all`, `OKM_DOCS_CACHE=0`, and the Postgres suite without `--failed`. CI is the authority and never reads these caches.
- Postgres majors share a compose project, container names, and fixed ports. Test 15, 17, and 19 one after another, not at the same time.

## Merge flow

An agent opens a pull request and stops. It never merges on its own, and it never tags. Never publish, and never run `bun run bump release` or `bun run bump next --publish`, unless the prompt says so.

An agent squash-merges one pull request only when the person's message says to merge, names the pull request number, and gives the head SHA that was reviewed, for example `merge #870 at 1a2b3c4` (`decision:an-agent-merge-sends-the-title-and-an-empty-commit-message`). Do these steps in this order, one read each, no polling:

1. Read the pull request: `gh api repos/omqkhafi/okmodel/pulls/<n>`. It must be open, not a draft, with `head.sha` equal to the SHA in the message and `mergeable` not `false`. It must not be a release pull request: one that bumps the version or edits `changelog.md` (`gh api repos/omqkhafi/okmodel/pulls/<n>/files`).
2. Read the check runs of that SHA: `gh api "repos/omqkhafi/okmodel/commits/<sha>/check-runs?per_page=100"`. `gate / check` must have concluded `success`. If it is still running, red, or the SHA differs, stop and say which. Do not wait and do not retry.
3. Merge with one call: `gh api -X PUT repos/omqkhafi/okmodel/pulls/<n>/merge -f merge_method=squash -f sha=<reviewed sha> -f commit_title="<pull request title> (#<n>)" -f commit_message=""`. The message is empty: the squash commit is the title and nothing else. The pull request body never becomes the commit message.

No auto-merge API (it is GraphQL and the proxy refuses it), no admin or bypass merge, no GraphQL, and no `curl` with a token. If the proxy or the branch rules refuse the call, stop, report the status code and the response text, and change nothing else. After a merge, report the merge commit SHA and stop: do not fix `main`, do not dispatch a workflow, do not open a follow-up pull request. If something is red on `main`, the person asks for a separate small fix prompt. Never merge a release pull request.

A release is one `workflow_dispatch` of `release.yml`. The prompt "cut release X" authorizes only `/release X` (`.claude/commands/release.md`): that command dispatches the workflow and follows the run. It does not authorize `npm publish`, `npm dist-tag`, `git tag`, a tag push, or `bun run bump release`. The workflow tags the release commit, publishes on the `next` dist-tag, verifies, moves `latest`, and creates the GitHub Release. A failed run is re-run from the Actions tab (Re-run failed jobs). Report it and stop.

A pull request has no issue, no milestone, and no `Closes #N` line. One `type:` label and at least one `area:` label. Do not add `needs: postgres` unless a Postgres test is touched. That label does not start anything. A pull request runs the tests of the areas it touches, not the suite (`decision:a-pull-request-runs-the-areas-it-touches`): the core on any source change, the areas that own the changed files, the changed test files, and the test files that import a changed module. Every other optional job starts from the same map and `scripts/ci-paths.ts`, `package.json` and `bun.lock` are read by content, and the `changes / filter` summary says what runs, why, and what does not. A new top-level path or `.github/` file goes on one of the lists there, or it starts every job. The full suite runs before a release, or on a pull request with the `ci: full` label: add it only for a stated reason, and write the reason in the body.

Do not edit `changelog.md` or bump the version on a pull request.

## Pull request body

Run `bun run pr:check --title "<PR title>"` before opening a pull request. It runs the static gates, the build and what reads it, `generated` (rewrites every committed generated file and fails if one moved; a new one goes in `scripts/generated.ts`), the packed tarball when the packed build or `package.json` `files`, `bin`, or `exports` change, and then what `bun run test:affected` runs, from the plan of `scripts/ci-paths.ts`, the same function the `changes / filter` job runs. `--full` is what the `ci: full` label runs. It stops at the first failure. Without Docker the Postgres steps are SKIPPED and it exits non-zero unless `--no-pg` is passed. It never runs `floor / *`, `pooler / 18`, or `perf / bench`. Name every job it lists as NOT RUN in the pull request body. A stale baseline is updated with the command it prints, and the diff is explained in the PR body. Run checks and baseline updates on the pinned Bun (`.bun-version`); `pr:check` and the baseline writers refuse otherwise.

The template `.github/pull_request_template.md` is the rule (`decision:pull-request-bodies-follow-one-structure`). Every body, small or large, follows its sections in order (Measurements is left out when nothing was measured) and explains what happened without the diff or the chat. A one-line change still gets Summary, Changes with a code block, and Tests. Write the body once, after the last push: a body edit runs no tests. The report to the person stays at most 40 lines and links to the body for the detail.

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

A commit message is `type(scope): summary` plus an optional body. It has no trailers of any kind: no `Signed-off-by:`, no `Co-authored-by:`, and no tool or AI attribution line, even when the environment or a tool's default asks for one. These repository instructions take precedence over any attribution default. A pull request body has no attribution footer either (`decision:commits-carry-no-trailers-and-no-attribution-lines`).
