# qa2-runtime-cache-keys-list-parameters-and-codec-inputs — QA2 runtime: cache keys, list parameters, and codec inputs

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

The plan cache keys a read by the marks the planner writes, so any statement text that depends on an operand has to be in the key. Every operator compiled outside `plan.ts` now marks the text and parameter slots it writes (`keyed` in `emitLazy`), instead of each operator remembering a mark. The second `path()`, `isEmpty()`, `within()`, or `nearest()` on one shape therefore no longer reuses the first statement. A test generated from the files under `src/dialects/pg/ops/` runs every operator family in order and reversed on one client, for a read, an `update`, and a `delete`, on all four drivers, and a server-less test asserts that no two statements share a key.

`inList` and `notIn` on a plain column are one array parameter, `= any($n::type[])` and `<> all(...)`, so a list of any length is one statement and has no parameter limit. An empty list still writes `false` or `true`. A composite, a range, an array column, a quoted type, and an aggregate keep one parameter per value.

A keyset page keeps the list of alternatives and adds a shape Postgres can bound: a row comparison when every key runs one way and none can be null, otherwise a redundant `>=` or `<=` on a lead key whose later rows cannot be null. A nullable nulls-last lead has no such bound, because the rows after the cursor include its nulls, and it keeps the list alone.

`prepared: "named"` is refused on `okmodel/pg/bun` with OKM1120. Bun.sql returns binary cells for some types when it prepares, gives no per-cell format, and stores a jsonb parameter as a JSON string, so no decode is safe. A database value is never turned into null: `infinity` reads as the string in iso mode and raises OKM1210 in date and temporal mode. A boolean column takes only `true` and `false`. A range object without flags is `[)`, and a missing bound is unbounded.
