# Size and cold start

Size, cold import, and type cost are reports (decision D354). No script has a byte, millisecond, or type-cost ceiling, and no CI check fails on a number. What fails is structure: an export that keeps an unrelated module, a featureless app that loads the catalog compiler or an unused operator, `okmodel/session` loading the roles config, a runtime entry that reaches the DDL renderer, and `layers-check`, `core-purity`, and `bundle-purity`. A public entry that gains a file in `dist` is reported, not failed.

## What each script does

- `bun run size` ([`scripts/size.ts`](../scripts/size.ts)) prints the numbers below and exits 1 only for the structural problems above, or when `dist/` is missing. Run `bun run build` first. CI runs it in the Before release `inform / size` job, with [`scripts/size-attribution.ts`](../scripts/size-attribution.ts), which splits the startup graphs by source module.
- `bun ./scripts/entry-cost.ts` ([`scripts/entry-cost.ts`](../scripts/entry-cost.ts)) measures what an unbundled app loads, from `dist`: the static closure of every `package.json` export, the forbidden modules per entry, the files a featureless PGlite app loads on Node and on Bun, and the runtime files with no static path to a dialect. The startup graph below stubs lazy imports, so it cannot see these. Two gates block, because they are purity rules: a runtime entry that reaches a forbidden module, and a dialect-free runtime file that reaches a dialect. A comparison with a stored baseline (`tests/fixtures/entry-cost/`: a gained or lost file, a load list, bytes) is drift. It is printed as a table and never fails, and `update` refreshes it at release prep (`decision:baselines-report-and-only-absolute-and-purity-gates-block`). The `package` test group runs the gates on every pull request (`tests/package.entry-cost.test.ts`), and the CI `static` job appends `entry-cost.ts summary` to its job summary. `report` and `worklist` print the numbers and never fail. `PERF.md` lists what blocks and what reports.
- `bun ./scripts/size-report.ts` ([`scripts/size-report.ts`](../scripts/size-report.ts)) runs on every pull request in the CI `static` job. It appends one table to the job summary, with the runtime entry, the startup graphs, the adapters, the CLI chunk sum, the tarball, the single-file connect bundle, the type-cost probes, and a cold-import median of 10 fresh Node processes. It always exits 0.
- `bun run type-cost` ([`scripts/type-cost.ts`](../scripts/type-cost.ts)) prints the TypeScript 7 instantiation and type counts for the probes. Check time is printed and is not a ceiling.

## What is measured

The startup graph is the bytes a process loads before the first query: every relative dynamic `import()` is an empty module, and the driver package is external. The runtime entry has no dynamic import, so its number is the single-file build. Adapter incremental bytes are the full adapter build less what the runtime entry already holds, and lazy adapter chunks count (D245). The full `bun build` of an app or a connect entry is printed as a reference. A reference row has no baseline. The total graph row adds the lazy chunks. A cold import is the median of five fresh Node processes in `bun run size`, and of ten in `size-report.ts`. A single sample varies by a millisecond or more on a shared machine, so read a cold-import delta of that size as noise. Install size is the unminified `dist/`, and tarball size is the packed file. Both are printed.

An `okmodel/testing` row and the archivable, validating, relations, and feature-full apps are printed so a feature's cost is visible. None has a baseline.

`shakenOperatorProblems` reads traits, tenancy, and the clock from the startup chunks only. A lazy `tenancy/scope-pool` chunk is not a failure. A static import of `okmodel/tenancy` is. The pull-request report also prints one single-file bundle of `scripts/app-connect-bundle.ts`: `bun build --target=bun --minify`, gzip level 9, and the metafile inputs whose path contains `catalog-compile` (D365). An artifact skips running the compiler. The file still carries it.

## Baselines

The deltas in the report are against two files. Both are reset at release prep from what a script measured, never typed. `size-report.ts` has no write flag (D354), so the first file is filled from its `collectSizeReport` result by a throwaway script:

| File | Written by |
| --- | --- |
| `tests/fixtures/size-report.json` (sizes, cold import, tarball, type cost) | `collectSizeReport()` from `scripts/size-report.ts`, written as JSON from a clean run (no section note) |
| `tests/fixtures/size-attribution.json` (bytes by source module) | `bun ./scripts/size-attribution.ts --update` |

The numbers live in those files and in the job summary, so this page keeps none.
