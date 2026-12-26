# a-search-configuration-is-declared-and-readers-rebuilt — A search configuration is declared and readers rebuilt

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

Text that mixes Arabic and English needs one configuration that stems each script. It had to be made by hand before the first push, and `okm check` did not see it. `searchLanguage(name, { copy, mapping, comment })` from `okmodel/pg/search` declares it, and `schema({ searchLanguages })` lists it. The catalog kind is `searchLanguage`, identity `(namespace, name)`, definition `{ mapping }` with every token of the default parser. A schema without one keeps its catalog hash.

`copy` is required, and the mapping is filled from it without a server, so `generate` needs no database. A name Postgres ships is refused, because `pg_catalog` is searched first. There is no custom parser, dictionary, or grant.

The plan creates a configuration after extensions and before types and tables, and drops it last. It refuses the drop while a declared object still reads it. Postgres does not rebuild stored vectors or index entries when a mapping changes, so the plan does: a stored generated column goes through the path of a changed expression, an expression index is built under another name and swapped, a check or exclusion constraint is added again, and a materialized view is refreshed. A reader is found in its stored text where the quoted name is used as a configuration: cast to `regconfig`, or the configuration argument of a text search function. `sql` text counts, and plain text that equals the name does not, so it neither rebuilds nor blocks the drop. A `tsvector` column the app fills is not known to the plan, which prints one line.

A live configuration that neither the schema nor the last snapshot declares stays, the way an unmanaged comment does. `okm pull` writes each one in the catalog namespace, because a pulled schema whose columns name it could not be checked without it.

The reprints and scratch checks run on temporary objects, `pg_temp` is not searched for a configuration, and the server may not have it yet. Each declared name is swapped for a shipped name that no text of the catalog uses, and swapped back.

At run time the value is sent with the catalog schema and a string as written. The core reads the value by shape, so an app that does not import `okmodel/pg/search` loads none of it.
