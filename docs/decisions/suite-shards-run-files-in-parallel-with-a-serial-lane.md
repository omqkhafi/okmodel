# suite-shards-run-files-in-parallel-with-a-serial-lane — Suite shards run files in parallel with a serial lane

- **Status:** accepted
- **Area:** ci
- **Supersedes:** none

---

A Postgres suite shard ran its files one at a time and, after the docs loop moved to its own jobs, set the wall time of a pull request. `scripts/postgres-suite.ts --shard` now runs `bun test --parallel=2` on the shard's files and then the serial lane (`scripts/postgres-serial-lane.ts`) one at a time. Two workers, not four: four were faster and failed on timing. `test / changed` runs with `--parallel`.

One cluster is shared by every file of a shard. A file goes in the lane, with its reason, when something that is the cluster's fails it: replay, the replica containers, the WAL position, the oldest running transaction. A collision a test can avoid is fixed in the test instead: a query that terminates backends names its own database or role. `scripts/ci-shard-proof.ts` fails when a lane entry is not a file the suite runs.

A file's duration comes from Bun's `--update-timings` JSON, printed in the job log as one `okm-timings:` line, because the gap between two log groups is no duration when files run at once. A shard is dealt by wall cost: a lane file in full, any other file by half.
