# search-distance-score-and-headline — Search distance, score, and headline

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Trigram search can order by distance and return a score, and full-text search can return a highlighted snippet. Each is a value next to `relevance`. No new method, no new `ErrorKind`, and no new registry code.

**`trgm.distance(q)` is `column <-> q`.** The SQL is `t."name" operator("public".<->) $1 asc` with a bound parameter and no `NULLS` clause, so a GiST `gist_trgm_ops` index can keep the order. On 60,001 rows with `limit: 5`, Postgres 17 planned `Limit` over `Index Scan using products_name_gist` and `Order By: (name <-> 'keybord'::text)`. There was no `Sort`. A GIN `gin_trgm_ops` index cannot order by `<->`. The same call planned `Limit` over `Sort` over `Seq Scan`, and the GIN index was not used. The handbook says to create the GiST index for that order. `similarity(q)` is `similarity(column, $n)`, unqualified, so the search path finds the function. In `orderBy` it is `desc`. Both are usable in `orderBy` and in an object `select`. An alias that is not a column uses the one trigram column in `where` or `orderBy` whose query string is the same. Zero or many columns is OKM1121. A distance or similarity in `where` is OKM1121. A missing `pg_trgm`, or one that lives only in another schema, is the existing OKM1811 (`Extension pg_trgm is not installed on the server.`) for a text `<->` and for `similarity` of text. `%`, `%>`, and a vector `<->` are not remapped.

**`headline(column, matches(q), options?)` is `ts_headline`.** The column is text. The server has no `tsvector` overload, so a `tsvector` column is OKM1124 rather than a raw driver error. The configuration and the tsquery function are the ones that `matches` stored. A language is bound as `$n::regconfig` on both. With no language, the tsquery function takes the database default and the headline configuration is `current_setting('default_text_search_config')::regconfig`. Options are `startSel`, `stopSel`, `maxWords`, `minWords`, and `maxFragments`. Integers are checked (`minWords` defaults to 15, `maxWords` to 35, and min must be less than max). The option string is one bound parameter. Selectors are single-quoted, with `'` and `\` doubled, which is what the server reads back. `<mark>`, `a,b`, and a value with quotes and commas round-trip. `ts_headline` does not escape the document, so the snippet is not safe HTML. The handbook says so and shows an escape step.

**`relevance(q, { rank: "cover" })` is `ts_rank_cd`.** Omitting `rank` stays `ts_rank`, byte for byte. `rank` is not an option of `matches`.

**Breaking.** None. Existing `relevance`, `matches`, `similar`, and `wordSimilar` SQL, the catalog hash, and plan goldens are unchanged.

Proved in `tests/search-distance.test.ts`, `tests/search-distance.test-d.ts`, and `tests/search-distance-pg.test.ts`. Postgres 15, 16, 17, 18, and 19.
