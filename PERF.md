# PERF.md

Where OKModel's time and bytes go, what measures each, and what a pull request may block on. Rule: evidence before optimizing. Readability is never traded for an unmeasured gain. A path is listed here only when a measurement or a documented design reason backs it.

## Three levels

| Level | What                                                                                                          | When                                                                                            | Blocks? |
| ----- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------- |
| 1     | `package / size`: `scripts/size-report.ts` and `bun ./scripts/entry-cost.ts summary`, both to the job summary | every pull request, from the dist artifact `package / build` already made                       | never   |
| 2     | `perf / bench`: the suites below, base and PR on one runner                                                   | only when the diff touches a hot path in the map                                                | never   |
| 3     | deep profiling: `bun --cpu-prof-md`, heap snapshots, the suites that need a database                          | by hand, on a machine with `bun run db:up`. No CI job and no schedule exists, and none is added | never   |

Level 1 time budget: about one minute for the whole job. Measured locally after `bun run build`, Bun 1.5.0, warm: `size-report.ts` 9.8 s, `entry-cost.ts summary` 7.0 s. The job's own checkout, setup, and artifact download are not in that number: read them off the first runs of `package / size` and write the total here.

## Hot paths

| Path                                                                      | Why                                                                                                                             | Suite                                                                        | Platform baseline                                                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `src/dialects/pg/keys.ts` `decodeUuid`, `encodeUuid`                      | every uuid column read and write runs one. The earlier decoder lowercased every value first, and the suite keeps it as a row    | `uuid-codec` (`packages/bench/src/codec-uuid.ts`)                            | the earlier decoder, kept as the `before` row                                                                  |
| `src/runtime/ids/okid.ts` `okid`                                          | one id per `okid()` call. The earlier minter asked the CSPRNG for a new array per call; the suite keeps it as a row             | `okid` (`okid.ts`)                                                           | `crypto.randomUUID` row                                                                                        |
| `src/runtime/validate/`                                                   | a table validates when it holds a rule, so every write to such a table runs it (header of `validate-write.ts`)                  | `validate` (`validate.ts`), `validate-write.ts` from `dist`                  | none yet                                                                                                       |
| `src/runtime/client.ts` `openClient`                                      | `db.for()`, `db.with()`, `db.use()` and `db.tx()` each build a new `openClient` over the same pool (header of `derive-cost.ts`) | `derive` (`derive-cost.ts`)                                                  | the `root` row, `createClient` over the same schema                                                            |
| `src/runtime/client.ts` typed calls (`one`, `insert`, `update`, `delete`) | the work between the call and the driver: handle, shape key, plan cache, row mapping                                            | `client-cost.ts`, `hot-path.ts`, `session-cost.ts`: need a database, Level 3 | `hot-path.ts` runs the raw driver call (Bun.SQL, node-postgres, postgres.js) on the same SQL beside the client |
| `dist/` entries, `scripts/entry-cost.ts`                                  | an app that imports `okmodel/pg` loads its whole static closure                                                                 | `entry-cost.ts`, `cold-import.ts`, `first-call.ts`                           | the cold import of the bare driver entry, `cold-import.ts`                                                     |

Not listed: query building, hydration of relations, and serialization. No profile or workload in the repository names a function there. Add a row when one does, with the suite.

## Exact numbers

Timing moves with the machine. These do not, so they are kept beside it.

| Number                                         | Where                                                                       | Now                                                                                                    |
| ---------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Files and bytes of each public entry's closure | `tests/fixtures/entry-cost/entries.txt`                                     | `okmodel` 2 files, 13,715 B. `okmodel/pg` 48 files, 314,724 B. `okmodel/pg/pglite` 19 files, 137,817 B |
| Files a featureless PGlite app loads           | `featureless-node.txt`, `featureless-bun.txt`                               | 70 on each                                                                                             |
| Runtime files with no static path to a dialect | `dialect-free.txt`                                                          | 63                                                                                                     |
| Runtime entry minified, gzip, cold import      | `tests/fixtures/size-report.json`                                           | 5,665 B, 2,173 B, 5.7 ms                                                                               |
| Round trips per operation                      | `tests/fixtures/wire-counts.json`, proven by `tests/wire-counts-pg.test.ts` | Bun.SQL: `one`, `insert`, `update`, `delete`, `upsert` 1. A transaction with one statement 3           |
| Modules per entry                              | `entry-cost.ts report`                                                      | print it before and after a change that adds an import                                                 |

`bun:jsc` `heapSize` after `gc()` is a bytes number, not a timing, but it moves with the allocator: take the median of several fresh processes and say so.

## Path to suite

`scripts/perf-suites.ts` holds this map. `tests/perf-suites.test.ts` fails when a suite is missing from this file or names a file that does not exist. `scripts/ci-paths.ts` writes `bench=<ids>` and the `perf / bench` job runs those suites.

| A diff that touches                                           | Runs         |
| ------------------------------------------------------------- | ------------ |
| `src/dialects/pg/keys.ts`, `packages/bench/src/codec-uuid.ts` | `uuid-codec` |
| `src/runtime/ids/`, `packages/bench/src/okid.ts`              | `okid`       |
| `src/runtime/validate/`, `packages/bench/src/validate.ts`     | `validate`   |
| `src/runtime/client.ts`, `packages/bench/src/derive-cost.ts`  | `derive`     |

Anything else runs no suite. No suite needs a database. One round of all four takes about 12 s here. `bun ./scripts/perf-bench-pr.ts --base <sha> --suites <ids> --rounds 5` runs the same thing by hand.

The runner alternates base and PR inside each round, reports the median and the spread (min to max over the median), and calls a row slower or faster only when the change is larger than the suite's noise threshold (5 percent until measured) and than the two spreads added. Two identical checkouts, 20 rows (A/A): at 3 rounds one row passed the larger spread alone; at 5 rounds with the two spreads added, none was called. Measure each suite's real noise on the runner and write it into `scripts/perf-suites.ts`.

## What blocks and what reports

| Blocks                                                                                                                                                | Reports                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| tests, typecheck, lint, format                                                                                                                        | size, cold import, type cost (`size-report.ts`, rule 9: no byte or timing ceiling)                                        |
| `layers-check`, `core-purity`, `bundle-purity`                                                                                                        | entry-cost drift: a gained or lost file in an entry, a changed load list, a stale baseline (`tests/fixtures/entry-cost/`) |
| `bun run size` structural findings (an export keeps an unrelated module)                                                                              | the entry-cost table: files and KiB per entry against the baseline                                                        |
| entry-cost: a runtime entry reaches a forbidden module (DDL renderer, plan order, catalog document, `tooling`); a dialect-free file reaches a dialect | Level 2 bench tables                                                                                                      |
| pack-contract, pack-tracked, the export snapshot                                                                                                      | Level 3 profiles                                                                                                          |
| round trips per operation (`wire-counts-pg`)                                                                                                          |                                                                                                                           |
| no timing, in any test, ever                                                                                                                          |                                                                                                                           |

Baselines are refreshed at release prep, never inside a feature pull request: `bun ./scripts/entry-cost.ts update`, and `size-report.ts`'s baselines by hand (`docs/size.md`).

## Skills

`.claude/skills/perf-review` reviews a diff against this file. `.claude/skills/perf-bench` measures a speed claim. A rule is Recommended, Investigate, or Avoid. Avoiding closures, array chaining, pooling, banning try/catch, and manual loops are not rules: at most Investigate inside a path that is listed above and measured.
