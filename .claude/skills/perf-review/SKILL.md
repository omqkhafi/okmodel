---
name: perf-review
description: Review a pull request or diff for performance and package-cost findings in OKModel. Use on any pull request that touches `src/`, `package.json`, or the build. Reads PERF.md first, prints one table of findings, never blocks and never rewrites code.
---

# perf-review

Evidence before optimizing. Readability is never traded for an unmeasured gain. This skill finds what to look at and says how to measure it. It does not block a pull request, does not edit a file, and does not ask for a micro-optimization.

## Workflow

1. Read `PERF.md` at the repository root first: the hot paths, the bench suite for each, the numbers tracked, and what blocks against what reports.
2. List the files of the diff: `git diff --name-only origin/main...HEAD`.
3. Sort each file. A file in a hot path of `PERF.md` (or a file it imports that the suite covers) is a **hot file**. Every other file is a **non-hot file**.
   - **Non-hot files get only the import and package checks:** `no-barrel-as-package-entry`, `lazy-import-optional-heavy-deps`, `no-top-level-io-at-import`, `static-import-paths`, `new-cycle-or-module-count-jump`, `new-dependency-vs-e18e`, `package-checks-on-package-changes`, and the correctness-with-a-cost rules that apply to any code that queries or caches (`parallel-independent-awaits`, `avoid-n-plus-one`, `avoid-unbounded-lists`, `batch-or-pipeline-statements`, `cache-keys-carry-tenant-and-permissions`).
   - **Hot files** also get `hot-path-algorithm-first`, `hot-path-object-shape`, `hot-path-mixed-types`, and `hot-path-per-call-allocation`. Each is Investigate unless a measurement is attached.
4. For each finding read the rule file in `rules/`: its category, its bad and good code, and how to measure. Run the measurement when it is cheap (`bun run build`, then `bun ./scripts/entry-cost.ts report`). Otherwise name it.
5. Do not raise `micro-optimizations-are-not-rules.md` items (closures, array chaining, pooling, try/catch, manual loops) as findings. At most one Investigate row, inside a measured hot path.
6. Print one table and nothing else as the verdict.

## Output

One table, one row per finding:

| file                  | rule                              | category    | how to measure                                             | fix now or follow-up |
| --------------------- | --------------------------------- | ----------- | ---------------------------------------------------------- | -------------------- |
| `src/runtime/x.ts:42` | `lazy-import-optional-heavy-deps` | Recommended | `bun ./scripts/entry-cost.ts report`, compare `okmodel/pg` | fix now              |

- **category** is the rule's own: Recommended, Investigate, or Avoid.
- **how to measure** is a command from the rule file or from `PERF.md`, with the number to compare.
- **fix now or follow-up**: fix now when the change is small and the rule is Recommended or Avoid and certain. Follow-up when it needs a measurement first (every Investigate), or is larger than this pull request.
- With no finding, print the table header and one row: `none | | | | `, and the list of rules that were checked.

## Limits

- Never blocks. A finding is information for the author and the reviewer. `PERF.md` lists what blocks (tests, purity, package contract) and those are CI's job, not this skill's.
- Never rewrites code by itself. Suggest the fix in the table, in words or a short diff, and stop.
- A timing claim needs `perf-bench` (`.claude/skills/perf-bench`). Do not state a speed gain or loss from reading code.
- Say what was not checked (a rule skipped, a command not run, a suite that needs a database).

## Rules

| Rule                                                                                               | Category    |
| -------------------------------------------------------------------------------------------------- | ----------- |
| [No N+1 queries](rules/avoid-n-plus-one.md)                                                        | Avoid       |
| [No unbounded lists](rules/avoid-unbounded-lists.md)                                               | Avoid       |
| [Batch or pipeline statements](rules/batch-or-pipeline-statements.md)                              | Recommended |
| [Cache keys carry tenant and permissions](rules/cache-keys-carry-tenant-and-permissions.md)        | Recommended |
| [Algorithm before micro-tuning, in a hot path](rules/hot-path-algorithm-first.md)                  | Investigate |
| [Mixed element or argument types, in a hot path](rules/hot-path-mixed-types.md)                    | Investigate |
| [Stable object shape, in a hot path](rules/hot-path-object-shape.md)                               | Investigate |
| [Per-call allocation, in a hot path](rules/hot-path-per-call-allocation.md)                        | Investigate |
| [Lazy `await import()` for an optional heavy dependency](rules/lazy-import-optional-heavy-deps.md) | Recommended |
| [Micro-optimizations are not rules](rules/micro-optimizations-are-not-rules.md)                    | Investigate |
| [A new circular import or a jump in module count](rules/new-cycle-or-module-count-jump.md)         | Investigate |
| [A new dependency is checked against e18e module-replacements](rules/new-dependency-vs-e18e.md)    | Investigate |
| [No barrel file as a package entry](rules/no-barrel-as-package-entry.md)                           | Recommended |
| [No I/O or computation at import time](rules/no-top-level-io-at-import.md)                         | Recommended |
| [sideEffects, publint, and attw on package changes](rules/package-checks-on-package-changes.md)    | Recommended |
| [Parallel independent awaits](rules/parallel-independent-awaits.md)                                | Recommended |
| [Static import paths](rules/static-import-paths.md)                                                | Recommended |
