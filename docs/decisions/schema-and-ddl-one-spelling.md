# schema-and-ddl-one-spelling — Schema and DDL one spelling

- **Status:** accepted
- **Area:** dialects
- **Supersedes:** none

---

This follows `decision:one-spelling-per-schema-idea`. Schema and DDL objects each have one spelling. A renamed form is OKM1120, and the fix names the new form.

A trigger is a table trigger unless `kind` is `"event"`. The table form takes no `kind`. An event trigger takes no table key. Mixed keys, including a key set to `undefined`, are OKM1120 and the message names the key. `enabled` is an event-trigger key. A table trigger does not store it, so the key is refused.

D343 kept a non-btree `using …` tail as an expression. A gin or gist column key is `method` and `elements` instead. An extension index is `index(column.ops(opclass)).using(method)`. `pg_trgm`, `hstore`, and `ltree` export a frozen `ops` constant. `btree_gin` and `btree_gist` export no operator class: the column type's default class is the one Postgres picks. A gin or gist column key is stored as `method` and `elements`. An older catalog that stored `using gin ("title" gin_trgm_ops)` plans as the same index. A tail that baked in `int4_ops` for every column does not: that index is recreated. `hnsw` and `ivfflat` stay expression tails.

`.unique({ global: "reason" })` is the only opt-out on a column. `omitDefaults` is `{ reason }`. A string is OKM1120.

`schema({ defaults })` takes `bigint`, `numeric`, `time`, and `id`, and applies them. A column option wins. `codecs` and `types` are OKM1120.

SQL text is a `sql` value: a domain check, `.default(sql`...`)`, a trigger `when`, a function `body`, an exclusion `where`, and a view query. A bare string is OKM1120. `.defaultNow()` stays.

`external(table)` returns a new marked table. The argument stays unmarked. `withOwner` still accepts `"ignored"`.

`okid` takes an options object. `okid(21)` is OKM1120. `extension("citext")`, `extension("btree_gin")`, and `extension("btree_gist")` replace the packs that only called `extension(name)`.

`manyThrough(table, through, { owner, target })` names the related table, then the join table. `owner` is the join column that points here. `target` is the join column that points there. `morph(targets)` takes the list only. The stem is the relations key. `morphMany` and `morphTo` stay as they are.

A column modifier that takes options refuses a non-object. A table `tenancy` value and a partition entry do the same.

`decision:schema-and-ddl-one-spelling`
