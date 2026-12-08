# operators-use-their-indexes-and-errors-name-columns — Operators use their indexes and errors name columns

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Three documented operators compiled to SQL that no index serves, or to SQL that answered another question, and four smaller paths gave a wrong or empty answer. Each fix below is one place for one rule.

**`wordSimilar(q)` is `column %> q`.** It was `column <% q`, which asks whether the whole column is similar to a word of the query. On 60,050 rows it returned 0 rows where `word_similarity(q, column)` selects 50, and it could not use a trigram index. It now means "q is similar to a word inside the column" and is written with the column on the left: `t."title" operator("public".%>) $1`. The plan went from a `Seq Scan` (382 ms) to a `Bitmap Index Scan` on a GIN `gin_trgm_ops` index (0.28 ms), under a custom and a forced generic plan. `similar` was already `column % q`, which is symmetric and indexed. There is no `strictWordSimilar`.

**`hasKey` and `hasAnyKey` are the `?` and `?|` operators.** They compiled to `jsonb_exists(col, $1)` and `jsonb_exists_any(col, $1::text[])`, which no GIN index serves (12.7 ms and 16.1 ms `Seq Scan` on 120,000 rows). They are `col operator(pg_catalog.?) $1` and `col operator(pg_catalog.?|) $1::text[]`, pinned to `pg_catalog` like the trigram and vector operators, and run in 0.06 ms with a `Bitmap Index Scan` under both plan kinds. The key stays a bound parameter. A `?` inside a key and the `?` in the statement text survive postgres.js, pg, Bun.sql, and PGlite. There is no `hasAllKeys`.

**`explain()` takes the parameters `find` takes.** A `bigint()` column holds a decimal string, and a JS number or bigint is also accepted in a filter. `sql()` hands the planner's parameter on as given and the driver writes it as text, so `find` ran. `explain()` refused the same parameter as "not text" (OKM1602). `explain()` sends the decimal text the driver does. A value that is not an integer is the same error in `find` and `explain`. The codec is unchanged: `bigint().default(0n)` is still refused as a default that is not SQL text.

**`okm generate` loads a schema whose imports have no extension.** Node resolves only the file a specifier names, so `import { notes } from "./tables"` failed with `Cannot find module` while Bun resolved it. `importProjectFile` in `src/tooling/migrate/project-import.ts` installs one resolve fallback on Node (`module.registerHooks`, Node 22.15 and later; the floor is 22.18). It runs only after Node's own resolution fails, only for a relative specifier, and never for a file under `node_modules`. It tries `.ts`, `.mts`, `/index.ts`, and `/index.mts`. A `./x.js` for an `x.ts` stays an error on Node, as `okm seed` already reports it. Bun needs none and skips it. The config, the schema, and the seed file load through it.

**A failed check names its columns, and a failed domain check names its table.** PostgreSQL reports a check with its table and constraint and no column, so `columns` was `[]` and `fields()` was `{}`. A check written with column handles has its columns in the schema, so `columns` and `fields()` name them keyed by SQL column name, as the unique-index case does: `fields: { price: "price_positive" }`. A check written as plain text declares none and stays empty. A domain check is reported with no table and no column. The error takes the table of the call that failed and keeps `columns` empty: the same domain can type several columns, and on INSERT PostgreSQL does not say which. A client can mark the form or the table but not one field. The message text is unchanged.

**Not changed, and why.**

- **`path()`** still compiles to `col #>> $n::text[]`. A bound segment serves a `#>>` expression index under a custom plan and no expression index under a generic plan; `col ->> $n` serves a `->> 'key'` index under a custom plan only. Only a segment written into the statement as a literal serves it under both. The literal escaper the dialect has (`quoteLiteral`) escapes only the quote and relies on `standard_conforming_strings` being on, which the runtime does not check, so a segment holding a backslash is not safe to inline there. That is a security decision, and it is open.
- **A generated `tsvector` column** is still in the default row. `hidden()` leaves a column out of the default row and `select` returns it at run time, but the type of `select` refuses a hidden key, and `hidden()` also redacts, drops the column from includes, and refuses `where` unless `filterable` is set. A typed `select` of a default-hidden column needs a decision on the shape, and no option was added.

**Breaking.** The statement text of `wordSimilar`, `hasKey`, and `hasAnyKey` changes, and so does `sql().text` for them; a plan golden or a logged statement that matched the old text no longer does. `wordSimilar` selects different rows: those the old text never found. `columns` and `fields()` of a check written with handles are no longer empty, and a domain check carries `table`. The catalog hash, the migration file format, and every `okmodel/*` export name are unchanged.

Proved in `tests/operator-indexes-pg.test.ts` (oracle, plan, and the four drivers), `tests/explain-bigint-pg.test.ts`, `tests/check-columns-pg.test.ts`, `tests/project-import.test.ts` (Bun and Node), and `tests/pg-operators.test.ts`. Real PostgreSQL 17 only; majors 15, 16, 18, and 19 were not run here.
