# watch-values-are-validated-and-deduped — Watch values are validated and deduped

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`watch()` and `partition()` return values the core calls (`decision:watch-and-partition-are-values-the-core-never-imports`). Interim QA of that change and the wave C reviews found five ways a value could be wrong or doubled, and four loose ends. This record fixes the rules; the catalog hash and the generated SQL of every accepted declaration are unchanged (the feature-values hash fixture still passes), and an old form is still refused.

**One watch compiler, whichever copy made it.** A project can load the package twice (a second install, or a schema package with its own copy). Each copy makes its own `objects` function, and the compile deduplicated by that function, so both ran over every watched table and the second set of triggers failed with OKM1023. The feature name is the identity now: the first `watch` value among the tables compiles every watched table once, and the first `partition` value runs the cross-table check once. A test unpacks `src` as a second copy and runs `generate`, `push`, and `check` on a project that watches one table with each copy; it ends with one trigger set per table.

**A value must be whole.** `schema()` checks the mark and every member the core calls (`objects`, `start`, `until` for watch; `compile`, `check`, and the `fields` array for partition). `{ "~feature": "watch" }` passed `schema()` and then crashed `generate`, `check`, and `doctor` with "compile.objects is not a function". It is OKM1948 at `schema()` now, naming `watch()` or `partition()`.

**The refusal says what was passed.** OKM1948 for an uncalled `watch` printed the function source, for `null` advised `watch({ ... })`, and for the other feature's value showed `watch: { ... }`. It says "a function that was not called", "null", "a partition() value", or "an object marked `watch` that `watch()` did not make", with a one-line fix. The old data forms (`true`, an object, other primitives) keep their text.

**A bundle refuses the old form with the same code.** In a single-file bundle the refusal module is not beside the output, so `watch: true` raised OKM1020 "Catalog compiler is not in this bundle". `catalog-load.ts` now answers a missing refusal module with a short OKM1948 that names the import, for `watch` and `partition`; every other refusal there still raises OKM1020. A bundle that calls `armCatalog()` has the long text. The cost on the `okmodel/pg` startup graph is 418 bytes minified and 172 bytes gzipped.

**The raw lock is cleared after the file that sets it.** `registerRawLock` is a process-wide slot. `call-guard.test.ts` filled it at module load and never cleared it, so a typed-raw file that ran later in the same `bun test` process read that lock and failed with OKM1601. This was the only reason the full Postgres 18 and 19 suites were red. The file registers in `beforeAll` and clears first in `afterAll`. A test runs both files in one process under two pinned `--randomize` seeds that used to fail. The registry itself did not change.

**Guarded clients keep the removed-member refusals.** `insert.check`, `insert.validate`, and `update.validate` throw OKM1204 on a table that validates, as non-enumerable getters. The guard wrapper copied enumerable members only, so on a guarded client they were `undefined`. The wrapper copies every own member with its descriptor. A test pins both clients. The earlier test that pinned `undefined` was changed, because a 0.11 caller should read the same message on a guarded client.

**The validated body hover shows fields.** `validate` returns a resolved `Body & InputMark`, so the hover reads `{ readonly email: string; ... } & InputMark` and not `InsertFrom<{ ... }> & InputMark`. A plain mapped type kept the alias (`Resolved<InsertFrom<...>> & InputMark`); a conditional `infer` expands it. `editor-check` has the fixture and fails when an internal alias appears in that hover.

**Two apps in one process.** An app with validation rules and `okmodel/validate` imported, and one without, are written at once on Postgres; so are a topology client and a plain client. Neither changes the other. These pass without a source change and stay as tests.

**Loads on the plain app.** Expression values carry their printer under a global symbol, so the index printer reads it from the value and does not import `expr/print`; a plain app builds no expression and loads neither it nor `path-sql`. The apps that do build expressions (`okmodel/expr`, `okmodel/session`) gain the printer, about 3.9 KB each. `isPool` and `isTopology` moved into `runtime/removed.ts`, which the client chunk already loads, so `runtime/target` is not a file. A featureless app loads three fewer files on node and on Bun. Two loads stay. `morph` is imported by the relations module, and a lazy load needs a new subpath. `contracts/prepared` is shared by the adapters, which cannot import the runtime; moving its text into an always-loaded file would add bytes to every entry to remove one small file from one path.
