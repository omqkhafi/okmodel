# qa2-runtime-cache-keys-list-parameters-and-codec-inputs — QA2 runtime: cache keys, list parameters, and codec inputs

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

The plan cache keys a read by the marks the planner writes, so any statement text that depends on an operand has to be in the key. Every operator compiled outside `plan.ts` now writes through a keyed sink (`keyed` in `emitLazy`), which marks each fragment and each parameter slot it writes. The second `path()`, `isEmpty()`, `within()`, or `nearest()` on one shape therefore no longer reuses the first statement, and an operator that is added later cannot forget a mark. The hand-written marks that sink made redundant are gone. A test over the files under `src/dialects/pg/ops/` fails until each one is covered by a family or exempt with a reason, and runs each family in order and reversed on one client for a read, an `update`, and a `delete` on all four drivers. A second test, with no server, asserts that no two statements share a key.

`inList` and `notIn` on a plain column of a built-in scalar type, or `citext`, are one array parameter, `= any($n::type[])` and `<> all(...)`. A list of any length is one statement and has no parameter limit. A length stays off the cast, and `char(n)` casts to `bpchar`. An enum, a domain, a composite, a range, an array column, and an aggregate or other expression keep one parameter per value. A domain would check the list against its constraint, which a comparison to one value does not, and a user type needs its name in the search path. An empty list still writes `false` or `true`. A column of a related table is a plain column of that table.

A keyset page keeps its list of alternatives and adds a shape Postgres can bound: one row comparison when every key runs one way and none can be null, otherwise a redundant `>=` or `<=` on a lead key whose later rows cannot be null. A nullable nulls-last lead has no such bound, because the rows after the cursor include its nulls, and it keeps the list alone.

`prepared: "named"` is refused on `okmodel/pg/bun` with OKM1120. With it Bun.sql returns binary cells for some types, gives no per-cell format, and stores a jsonb parameter as a JSON string, so no decode is safe. A database value is never turned into null: `infinity` and `-infinity` read and write as those strings in iso mode on `timestamptz`, `timestamp`, `date`, and `interval` (PostgreSQL 17 and later), and raise OKM1210 naming the column and the mode in date and temporal mode. An interval has no `Date`, so its date mode is iso. A boolean column takes only `true` and `false`, anything else is OKM1210. A range object without inclusive flags is `[)`, a missing bound is unbounded, and the write and filter types make the flags and bounds optional in the object form while a read returns all of them.
