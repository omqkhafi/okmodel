# runtime-entries-load-only-what-they-use — Runtime entries load only what they use

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`decision:cost-is-measured-per-entry-not-per-startup-graph` measured what each public entry loads from `dist` and found one cause: `quoteIdent` lived in the DDL renderer, `src/dialects/pg/ddl.ts`. That module also imports the catalog plan order and the catalog document. So every module that quoted a name pulled the renderer and both catalog modules into each runtime entry that reached it, and 19 entries violated the forbidden-module rule in 57 lines of `known-violations.txt`. This step moves the symbol and nothing else. No behavior, no public export, and no size gate changes.

**The audit.** A source-level import walk from each runtime entry file found eleven modules in the runtime closures that imported `ddl.ts`. Every one imported only `quoteIdent`: `path-sql`, `index-print`, `view/compile`, `ops/lane`, `watch-ddl`, `watch-feed-ddl`, `event/presets`, `fn/index`, `fn/body`, `fn/touch`, and `policy-compile`. `path-sql` and `index-print` reach 18 and 16 entries, which is why one function cost so much. `plan-order.ts` and `document.ts` had one importer each in those closures, `ddl.ts` itself. No runtime entry imported either directly.

**The moves.**

1. `quoteIdent` moved from `src/dialects/pg/ddl.ts` to `src/dialects/pg/quote.ts`, next to `quoteLiteral`. That file imports nothing. All 71 importers were repointed, tests included, and `ddl.ts` keeps no re-export. Known violations went from 57 to 0.
2. Two copies of the same function, both named `quotedIdent`, were replaced by `quoteIdent`: one in `ext/using.ts` and one local to `runtime/tenancy/rls.ts`. `ext/call.ts` and `ext/pgvector.ts` imported the one in `using.ts`, and `using.ts` imports `table()`, the filters, and the index printer. The text is identical. The extension entries `fuzzystrmatch`, `pgcrypto`, and `unaccent` dropped seven files each in this move, and 11 from the start.

**Measured**, unminified `dist`, Node 22.23.5 and Bun 1.4.4. `okmodel/pg` went from 48 files and 426.1 KiB to 46 files and 276.6 KiB, which matches the experiment the step was planned from. The featureless load list went from 72 files and 614,242 bytes to 70 files and 461,159 bytes, the same list on Node and on Bun. All 40 entries together went from 818 files and 8,247.3 KiB to 754 files and 5,316.5 KiB. The single-file connect bundle is unchanged within noise: 511,016 to 510,970 min bytes, and 159,293 to 159,417 gzip bytes. No entry gained a source module. The files that appear in the baseline diff are chunks that the bundler split differently once the renderer left the shared chunk. `okmodel/migrate` and `okmodel/testing` gained 8 files each with the same modules, and `okmodel/ext`, `internal`, `citext`, `seq`, and the `workerd` file gained one or two small chunks. Those are the price of finer chunks: an entry that used a piece of the old large chunk now loads a smaller file for it.

**Not moved, and why.** The audit did not support these, and moving code only to shrink a row is not the aim.

- `buildIndex` out of `table.ts`. It was built and measured. The extension entries lost `table()` and the filters, which is 8 KiB and one file each, not the 51 KiB the edge weight showed, because the old chunk shares code the entries still need. `okmodel/pg` and five other entries gained one file from the split. Every extension entry is imported next to `okmodel/pg`, so an app that uses one loads `table()` anyway. Reverted.
- `statement` out of `window.ts`. No entry reaches `window.ts` through a static import, so nothing remains to move.
- `relationTable`, `printIndexText`, `compositeAccess`, `creationOrder`, and `compositeType`. These edges were heavy only because of the renderer. After move 1 they are below 40 KiB or are not reached by a runtime entry.
- `runtime/validate` to `schema` (`addSchemaHook`, `addSchemaExtension`) and to `client` (`queryHandle`). The first is the registration of a feature into `schema()`, and the second is the client the validators wrap. Both are feature wiring, which a later step owns, and `okmodel/validate` loads next to both in any app.
- The `workerd` file and `okmodel/pg/catalog` still reach `contracts/catalog/build.ts` and the catalog compiler on purpose: a Workers script has no `import.meta.url`, so the `workerd` file imports the compiler statically, and `okmodel/pg/catalog` is the entry that compiles a catalog. Neither reaches the renderer, the plan order, or the catalog document, so neither needs an exemption. The two exemptions are still `okmodel/migrate` and `okmodel/testing`. No exemption was added.

**The ratchet.** A file that leaves an entry's closure, or the featureless load list on Node or Bun, now fails with "baseline is stale, run bun ./scripts/entry-cost.ts update". Before, it was a note. A baseline that listed a file the entry no longer loaded let that file come back with no failure. Bytes stay report-only, so a byte change still needs no refresh. The dialect-free list keeps its note for a file that became dialect-free and is not listed, because a missing line there only hides a gain and never lets a path in. `tests/package.entry-cost-plants.test.ts` plants a lost file in a fixture and a baseline that lists one file too many, and checks that a static import turned into a `import()` leaves the closure, so a dynamic import is still not an edge. The old gate passed these cases and the new one fails them.

**What this does not cover.** `known-violations.txt` stays as a mechanism with no lines. A new forbidden-module path fails the gate, and an entry that must reach one is `exempt` in `forbidden-modules.txt` with a reason, not listed. Cold import time and tarball size are reported in the pull request. They are not gated, in line with `decision:cost-is-measured-per-entry-not-per-startup-graph` and D354.
