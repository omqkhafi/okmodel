# any-word-search-and-a-query-the-rank-reads-once — Any-word search, and a query the rank reads once

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

**`match: "any-word"` finds rows with at least one of the words.** `search`, `matches`, and `relevance` take it. The query is `replace(plainto_tsquery($1::regconfig, $2)::text, ' & ', ' | ')::tsquery`, without the `::regconfig` argument when no language is passed. The caller's text is only the parameter, so there is no escaping to get wrong. `plainto_tsquery` parses it, drops punctuation and operators, and joins the words with `&`. Only that joiner is rewritten. `where`, the rank, and `headline` write the same expression.

Quotes and minus are ignored. A word the parser splits, such as a hyphenated word, matches by any of its parts. Stop words only, or spaces only, make an empty query, which matches no row. Every matching row is ranked, and this mode can match far more rows than the others. The default `ts_rank` puts a row with more of the words first. `ts_rank_cd` (`rank: "cover"`) may not.

**The rank reads the query from a scalar subquery.** Every mode and both rank functions emit `ts_rank(t."doc", (select <query>))`. A prepared statement moves to a generic plan after five runs, and an inline call then parses the text once for every ranked row. The subquery is an `InitPlan` that runs once.

**`where` stays inline.** The planner reads the query to estimate how many rows match. In a subquery it loses that estimate: a natural search for two rare words ordered by `id` went from 0.8 ms to 53 ms.

This replaces one line of `decision:search-distance-score-and-headline`, which says that omitting `rank` keeps the `ts_rank` text byte for byte. The rest of that decision stands.

**Breaking.** No API change. The SQL text of `relevance`, and of the order `find({ search })` adds, changes. The rows and their order do not.
