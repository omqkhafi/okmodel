# a-raw-fragment-can-opt-into-named-statements — A raw fragment can opt into named statements

- **Status:** accepted
- **Area:** runtime, dialects, adapters
- **Supersedes:** none

---

Amends the "no raw-fragment API" sentence of `decision:named-statements-on-bun-sql-for-proven-statements`. A raw fragment can opt into a named statement by passing `countOnly(types)` where the result class would go. The typed hints, the breaker timings, and the `prepared: named()` option are unchanged. `int4` (OID 23) stays off the proven result-column list.

**One form.** `countOnly` is exported next to `raw` and `fragment` from `okmodel/pg`. The list is the declaration: one plain string per fragment parameter, in order, from the parameter types the proof already allows (`text`, `uuid`, `bigint`, `smallint`, `json`, `jsonb`, `date`, `timestamptz`, `timestamp`, `integer`, `boolean`, `numeric`, `real`, `double precision`, `bytea`). They stay strings. There is no second spelling and no constant for the caller to import. A cast on `$n` has to be that type. A parameter with no cast takes the declared type. `json` and `jsonb` are rewritten to `$n::text::<type>` on the named text only, so a string is not stored twice. The check runs before any statement is sent.

**Refusals.** A type outside that set, a list whose length is not the fragment's parameter count, or a cast that differs is OKM1120. The message and the fix name the accepted set. `countOnly` beside a class does not compile, and at run time it is OKM1120 whose fix says to pass `countOnly(types)` or a class, not both. No new error code.

**Result.** The caller reads the row count and no cell. The value is a frozen `{ readonly length: number }` (`CountRows`). It is not an array. The adapter treats a count hint as "do not decode and do not compare result column OIDs", so the OKM1120 that follows a changed result column does not fire on `returning 1`. That column is `integer`, which Bun delivers in binary on a named statement. Counting uses the result's length. The proven text list is not widened.

**Where it runs named.** The hint is built next to `writeHint` in `src/runtime/named.ts`, loaded by `import()` from the raw runner, so the featureless graph does not gain that module. A hint is attached only when the pool was opened with `named()` and the session is outside `tx()`. A call inside `tx()` runs and stays unnamed. postgres.js and node-postgres already name every parameterised statement under `prepared: named()`; there `countOnly` applies the same checks and returns the count without a cell. On Bun.sql a proven hint names the statement. A fragment with no parameters stays unnamed (`no-parameters`). A call whose bound parameter count differs from the fragment, which is what a tenant predicate does on a read, stays unnamed (`shape`). Both reasons already existed. A tenant write stays OKM1702, the same as a class raw write.

**Failures.** 42P05, two 26000 in a minute, 0A000, 08P01, and the breaker behave as they do for a typed write. A write whose connection is lost is not run again. It surfaces as OKM1402, the same mark `decision:a-lost-reply-on-a-single-write-is-outcome-unknown` puts on one autocommit write. A count write goes through `runWrite`. A count read calls `pool.execute` and is not marked.

**What a class raw cannot prove.** It never builds a hint, so the named client is never asked. It has no table column for a `returning 1` result, and `resultTypes` refuses a column it cannot find (`result-type`). OID 23 is binary and is not in the proven result list, so a hint that named it would be `column-type` and stay unnamed. An empty column list fails the OID comparison when the driver reports columns, and on a driver that reports none the following cell decode would still read the binary value. Fragment parameters are text, which is not the column `dataType` check a typed call uses. `decodeRows` and `resultFrom` read every cell. `countOnly` is the path that skips those steps. A measurement on Bun 1.4.2 showed `returning 1 as n` arriving as a binary int4 with `length` 1 and no thrown decode, so the count is that length.

**Amended by `decision:raw-statements-run-named-under-named-on-bun`.**
