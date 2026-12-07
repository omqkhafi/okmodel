# composite-and-range-are-values-the-core-never-imports — Composite and range are values the core never imports

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`t.composite(...)` and `t.range(...)` were builders on the `t` namespace, so `okmodel/pg` loaded and exported the composite and range modules for every app, whether or not it declared a user-defined type. Since 0.12 the app imports the constructor and calls it: `composite` from `okmodel/pg/composite` and `rangeType` from `okmodel/pg/range`. The arguments are the ones the builders took, so a migration replaces `t.composite(` with `composite(` and `t.range(` with `rangeType(`, and adds the import.

The constructor is `rangeType`, not `range`. `okmodel/expr` already exports a `range` for range expressions, and an app that imports both would have to alias one. `composite` keeps its name because nothing else uses it.

The value already carried its implementation. A composite or range column builder holds a mark (`compositeMark`, `rangeMark`) that the catalog reads, so no contract type was added, unlike `watch` and `partition` (decision:watch-and-partition-are-values-the-core-never-imports). The change removes the builders from `t` and from the `okmodel/pg` exports, and the core imports neither module. The two new subpaths are the only additions to the exports map.

The old forms are refused. At compile time `t.composite`, `t.range`, `pg.composite`, and `pg.range` do not exist. At run time `t.composite(...)` and `t.range(...)` throw OKM1949 (since 0.12) and name the import and the call to write. The refusal text loads through the same lazy path as OKM1948, so it is on no startup graph; the bundle and Workers entries install it explicitly. `okm pull` writes the new form and the imports it needs.

The catalog hash and the generated SQL do not change. Twenty-five declarations in the old and the new form give the same hash, and a closed loop with rows (generate, apply, check, pull, check) ends with a pulled project that holds the new form.

Entry-cost enforces the rule: the two modules are forbidden in every entry that is not tooling or one of the two subpaths. Moving the builders out also exposed one real load in a plain app, the expression helpers reached through the index printer. The brand and its guards moved to `expr/brand.ts`, so the plain app no longer loads `expr/index`; `okmodel/pg` is 28 KB smaller in its file set. Two other edges stay: the index printer's use of the expression printer, which needs a lazy synchronous load or a change in when errors throw, and `morph`, which needs a new subpath. Both are left for a later change.
