# messages-and-cli-output-say-what-happened-and-what-to-do — Messages and CLI output say what happened and what to do

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A batch of error texts and CLI lines said less than the caller needed: a status that was a bare `number`, a count that rounded, a progress line with a made-up key, a suggestion that offered another column's data. Each change below is a wording or a typing change. The catalog hash, the generated SQL, the migration file format, and every `okmodel/*` export name are unchanged, except for the one plan label under **Breaking**.

**`toHttp().status` is a union.** `toHttp()` answers `HttpError<422 | 409 | 404 | 403 | 503 | 500 | S>`, where `S` is the status an override passed to the call adds (`toHttp({ input: 400 })` adds `400`). A call with no argument cannot name the overrides of `connect({ errors: { http } })` in the type, so a project that sets those compares against `number` through `expect<number>(...)` or `HttpError`. `tests/error.test-d.ts` pins the union, the override, and a loose `number`.

**A unique index on one expression keys `fields` by the column.** `lower(email)` keyed `fields` by the expression, so a form could not find its field. When the expression reads exactly one column of the table, `fields` and `columns` name that column and `reason` keeps the expression: `fields: { email: "people_expr_idx" }` and `Unique violation on people.lower(email) (people_expr_idx)`. An expression that reads two columns, or a function call alone, keeps the old key.

**Hatch metadata tells a flag from a reason.** `okm migrate apply --allow-blocking`, `--allow-protected`, and `--allow-pooler` are boolean flags with no argument. Their `requiresHumanReason` is `false` and their error page says "A flag for one invocation. It takes no reason." `-- okm-allow` and `unscoped()` still need a reason. The `requiresHumanReason` schema type is `boolean` and the `--allow-blocking` help line says it is a flag.

**Number reads refuse a value a double cannot hold.** `count()`, the aggregate `count` and `countDistinct`, a computed count, and a window count read one helper, `decodeCount` in `src/dialects/pg/misuse.ts`. A count past 2^53 is OKM1210 and says to read it as a string. `raw()` on a `bigint` column with `codecs.bigint: "number"` is OKM1210 with the column named, not a rounded number and not OKM1601. The `bigint({ as: "number" })` message ends with "Read it as a string with bigint({ as: "string" }) for the exact value." Internal counts (`write.ts`, `sort.ts`, `archive.ts`) are unchanged.

**A write that a codec refuses names the column.** A JS number on `t.numeric()` is OKM1210: `Field price is numeric and takes a decimal string such as "12.50", not the number 12.5.` A `timestamptz` text with no `Z` or offset is OKM1210: `Field at is a timestamptz and "2020-01-01T00:00:00" has no UTC offset. Add Z or an offset such as +03:00, for example 2020-01-01T00:00:00Z.` A hidden or sensitive column keeps `Field x was rejected.` and never repeats the value. Only the write path says this. A filter or a read that is refused keeps the codec's own text, so the startup graph does not grow.

**Required-column questions.** `data.needs.suggest` offers the declared default, then a constant of the column's type (`''` for text, `0`, `false`, `now()`), then the picklist labels. It never offers another column. The interactive menu still lists sibling columns, as before. `okm migrate check` prints the first failure with its code and indents the later ones two spaces under it, with a code only when it differs from the first.

**The plan for a volatile default.** `add column ... default random()` fills rows the table already has, so its last step is `set-not-null` in class contract, the same as the manual plan and the `--fill` plan. `notNullSteps` has one kind and no longer takes it as a parameter.

**Backfill progress.** The line is `backfill <id> step <n> batch <b> rows so far <r> key <k>`. `rows so far` is the total since the step began. On the final batch `key` is the table's real tail (one `select ... order by ... desc limit 1`), and `-` when there is none. A fill step first runs `select 1 from t where c is null limit 1`. With no row, apply prints `backfill <id> step <n> no row to fill, so the walk is skipped`, records the checkpoint, the step, and the finish in one transaction, and walks nothing. A probe that fails for any reason falls back to the walk, so the probe can only save work.

**One `allow` line.** `okm check` prints `allow <migration> step <n> <code> <class>[ DESTRUCTIVE]: "<reason>"`, with the reason quoted, cut at 200 characters, and `…` inside the quotes when cut. The `untrusted migration.comment:` label is gone from the text. `--json` still marks the reason untrusted. The line is documented on the check page.

**OKM1513 on a replace plan.** The fix says the plan already moves every column onto the new type before the drop, so no column is left on it, asks to confirm that each row with a removed label should take the label `--replace` gave it, and then gives `--allow OKM1513=<reason>`.

**OKM2132, an information-only finding.** A tenant table (a table with the tenant key column, not `global()`) with no index whose first column is the tenant key is a `hint` in `okm check`. It has no escape hatch, no option, and no effect on the exit code. A table with an expression index is not decided and is not reported. A schema with no tenancy has no finding. `index(columns.x)` on a tenant table already puts the key first, so the fix is one index on the columns the reads use.

**Breaking.** The plan class of a volatile-default add-column migration changes from expand to contract, and so does its plan hash, so a migration generated before this change keeps its stored hash and class and a regenerated one carries the new ones. Eight plan goldens changed and only in that line. `requiresHumanReason` is `false` where it was `true` for the three flag hatches, so a client that required a reason argument for them drops it. The `backfill` progress line says `rows so far` where it said `rows`. The `okm check` `allow` line lost its label and gained quotes. Typed `toHttp().status` fails a comparison to a number outside the union on a project that sets `connect({ errors: { http } })`.

Not changed: the catalog hash, generated SQL other than the volatile-default label, `okm_history`, the migration file format, filters and reads, and any `okmodel/*` export name.

Proved in `tests/error.test-d.ts`, `tests/codec-messages-pg.test.ts`, `tests/number-reads-pg.test.ts`, `tests/cli-messages-pg.test.ts`, `tests/escape-hatch-text.test.ts`, `tests/schema-rules.test.ts`, `tests/backfill-pg.test.ts`, `tests/enum-rename-pg.test.ts`, `tests/allows.test.ts`, and `tests/plan-golden.test.ts`, each failing on `main` first. Real PostgreSQL 16 only; majors 15, 17, 18, and 19 were not run here.
