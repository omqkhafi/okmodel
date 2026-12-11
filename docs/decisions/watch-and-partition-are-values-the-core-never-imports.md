# watch-and-partition-are-values-the-core-never-imports — Watch and partition are values the core never imports

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`watch` and `partition` were table options the core read as data: `watch: true`, `watch: { push, feed }`, `partition: { by, key, ... }`. To act on them the core imported the trigger and feed compilers, the partition rule compiler, and the watch runner, so every app loaded or inlined them, and a single-file bundle carried about 45 KB of minified code for features the app never used. Since 0.12 the option holds a value. The app imports `watch` from `okmodel/pg/watch` or `partition` from `okmodel/pg/partition` and calls it: `watch: watch({ feed: { keep: "7d" } })`, `partition: partition({ by: "range", key: "at", every: "month" })`. A call is always written, and `watch()` with no argument is valid. The argument accepts what the old option accepted.

The value carries what the core needs. `src/contracts/feature.ts` is a type-only contract: `WatchFeature` holds `push`, `feed`, and the three functions the core calls (`objects`, `start`, `until`); `PartitionFeature` holds the key `fields`, `compile`, and `check`. The core calls these members and imports neither module, so an app that never calls them loads none of their files. Every `watch()` call returns the same three functions, so the core compiles the watch objects once per distinct `objects` function, not once per table. The tooling entries (`migrate`, `testing`, the CLI) may import the feature modules, and `okm pull` writes the new form with the two imports.

Types follow the value. A table without `watch()` has no `db.<table>.watch` or `until`, and a table without `partition()` has no partition API. The old forms are refused at compile time, because `watch` and `partition` accept only the value types, and at run time with OKM1948 (since 0.12), thrown from `schema()`. The message names the import to add and the call to write. The refusal text is loaded by the same lazy path as the catalog compiler, so it is on no startup graph. `partitions` without `partition()` is OKM1932 and names the call. There is no public helper to make a feature: the contract is internal, and only the two subpaths were added to the exports map.

The catalog hash and the generated SQL do not change. Fifteen declarations in the old and the new form give the same hash and plan, and a closed loop per feature (generate, apply, check, migrate verify, pull, check) ends with a pulled project that holds the new form and its import. Entry-cost enforces the rule: the feature modules and the compilers behind them are forbidden in every entry that is not tooling or one of the two subpaths, the featureless load lists name none of their files, and the dialect-free list now fails in both directions.

One consequence is a behavior change. `db.watch(channel)` is the runner too, so it needs a table that calls `watch()`; `watch({ push: false })` adds the runner and installs no trigger. An app without one gets OKM1948 from `db.watch(channel)` where 0.11 listened on the channel. The type of `db.watch` stays unconditional, so this is a run-time error.
