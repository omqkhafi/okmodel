# baselines-report-and-only-absolute-and-purity-gates-block — Baselines report, and only absolute and purity gates block

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A check that compares a measurement with a stored baseline reports. It prints a table and never changes an exit code. A check that states an absolute fact or a purity rule blocks. A timing never blocks, in a test or in CI. This settles how `scripts/entry-cost.ts` behaves; it changes gates 1 to 4 of `decision:cost-is-measured-per-entry-not-per-startup-graph` and leaves the rest of that record as written (D354 still holds: no byte or timing ceiling).

Why: most recent CI failures were stored baselines going stale (`entries.txt`, the featureless load lists, `dialect-free.txt`), not regressions. A red run that says "run update" is a person's time spent on a file, and the diff it asks for is the same diff the report already shows.

**Blocks** (a non-zero exit, in `tests/package.entry-cost.test.ts` and `bun run pr:check`):

- a public runtime entry reaches a forbidden module that `known-violations.txt` does not list (the DDL renderer, the plan order, the catalog document, `src/tooling/`);
- a file in `dialect-free.txt` gains a static path to `src/dialects/`.

**Reports** (the drift table of `bun ./scripts/entry-cost.ts`, and `package / size` in the job summary):

- an entry gains or loses a file, an entry the baseline does not know, a baseline entry the package no longer exports;
- a listed known violation that no longer occurs;
- a file joins or leaves a featureless load list. A runtime that cannot trace (Node or Bun missing) is a note;
- a runtime file that became dialect-free and is not listed, and a listed file that is gone;
- bytes, as before.

The baselines are refreshed at release prep with `bun ./scripts/entry-cost.ts update`, and `.claude/commands/release.md` and `docs/release.md` say so. A feature pull request does not refresh them, so two feature pull requests never conflict on `entries.txt`.

Level 2 benchmarks (`perf / bench`) follow the same rule: base and pull request on one runner, a few paired interleaved rounds, the median and the spread, a table in the job summary, no assertion, no pull request comment, no `pull-requests: write`. `PERF.md` holds the hot paths, the suite for each, and the list of what blocks and what reports. No file under `src/` changed.
