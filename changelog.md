# Changelog

Release history for `okmodel`. One section per published tag, in reverse order.
This file is the canonical source.

Upcoming work lives under `## Unreleased`. `bun run bump next` moves
`package.json` to `<next release>-next.N` and leaves this section in place.
`bun run bump release` drops the suffix and promotes the section into
`## v<version> — <YYYY-MM-DD>`. Every bullet belongs to an
`### ✨ Added` / `### 💥 Breaking Changes` / `### ♻️ Changed` / `### 🐛 Fixed`
group (also `### ⚠️ Deprecated` · `### 🔥 Removed` · `### 🔒 Security` when
needed). Large groups add `####` area headings (`contracts`, `dialects`,
`adapters`, `runtime`, `tooling`, `docs`) so the list stays scannable.

## Unreleased

## v0.12.5 — 2026-12-31

This patch release makes `okm generate`, `check`, `push`, and `migrate verify` agree on more schemas, so that a correct project shows no difference; adds, changes, and drops indexes on partitioned tables; changes a column's type under a policy or a generated column; and works with more limited logins. `adhoc()` is renamed to `readSql()`, and `writeSql()` runs one write an operator typed. Some upgrades need a migration or a step by hand: read the upgrade notes first. No floor moves: Bun 1.5.0, postgres.js 4.2.0, `@neondatabase/serverless` 1.2.1, and PostgreSQL 15 to 19 stay as in 0.12.4.

### 💥 Breaking Changes

- `adhoc()` is renamed to `readSql()`, and the type `AdhocResult` to `ReadSqlResult`. There is no alias: rename each `.adhoc(` call and type import. TypeScript reports the old name, and a call that keeps it fails because the method is gone. A guard or a rule that compares `call.method` with `"adhoc"` no longer matches and reports nothing, so compare with `"readSql"` (#1019).
- Upgrade: a project with `roles` in the config gets one `expand` migration that says `-- no steps` when a policy of its own applies to a role whose name is not its key, or when the schema has `guardDdl` with `Guard.roles`, or a materialized view and `minPostgres` below 17 or not set. The catalog now records what `connect()` reads there. Run `okm generate` and `okm migrate apply` before the new application version starts; with `okm push`, one push. Until then `connect()` refuses with OKM1825 or OKM1520. (#1013).
- Upgrade every `okm` that reads the same migrations directory together: a snapshot that 0.12.5 writes can hold fields that 0.12.4 refuses with OKM1020 or OKM1027 (#1013, #1015, #1021).
- Upgrade: run `okm migrate apply` once, also when nothing is pending, or `okm push`, so that the roles in the config can read the four `okm_history` columns that `connect()` reads (#1022).
- Upgrade: a policy or an index with a `sql` fragment inside `or()` or `and()` was stored with the fragment as text. The next migration corrects it: run `okm generate` and apply it (#1034).
- Upgrade: under a signed session, a view that reads `tenancy.tenant` read the unsigned `app.tenant` setting instead. It gets a migration that replaces it, and so does a view that reads a signed handle in a schema other than `public`. Run `okm generate` and apply it (#1034).
- Upgrade: under a signed session, a policy in `public` that used a signed handle or `tenancy.tenant` inside an `okmodel/expr` helper gets one `alter policy`. Run `okm generate` and apply it: with `tenancy.tenant` there, the old policy read the unsigned `app.tenant` setting (#1025).
- Upgrade: a counter `when` written with an `okmodel/expr` helper was stored by 0.12.4 as `#0`, so every insert into such a table fails on 0.12.4. Run `okm generate` and `okm migrate apply` once, or `okm push` once: the counter function and its trigger are replaced. Upgrading the package alone does not change the database. Until that step, `connect()` on 0.12.5 refuses with OKM1520, except in an app that still reads the `.okm` files 0.12.4 wrote: it connects, and the inserts keep failing. A project with no such counter is not affected (#1034, #1041).
- Upgrade: after `describe()` of a schema where a table sets `namespace`, `catalogHash` and `startupHash` change. No database needs a migration. If you saved those hashes, save them again (#1030).
- Upgrade: an index that 0.12.4 recorded as dropped from a partitioned table, and did not drop, is planned again by the next `okm generate`. The drop locks the table and its partitions until it ends (#1031).
- Upgrade: `okm check` asks for a partition that `retain` dropped under 0.12.4. Run `okm partitions maintain <table> --record-dropped` once, after reading it with `--dry-run` (#1028).
- Upgrade: `okm push` stops with OKM1827 where it would move a table into the schema a `namespace` names and nothing shows that OKModel declared it. If the table is OKModel's, run `okm push --allow-table-move` once (#1011).
- Upgrade: a migration that an earlier version wrote after an app role rename, that only revokes `PUBLIC` from an existing `okm_refresh_` helper, and is not applied yet, needs `--allow-protected` once (#1017).
- `okm migrate verify` now also reports OKM1549 for a change that only the stored catalog holds, which `okm generate` writes as a migration (#1039).
- `run()` on a named watch now rejects, and the subscription stops, when the feed cannot start because of a refusal or a missing right (#1018).
- `.default()` with a call of a declared function, such as `.default(mk())`, is OKM1060, which names the `sql` form that works (#1021).

### ✨ Added

- `writeSql()` runs one `INSERT`, `UPDATE`, `DELETE`, or `MERGE` an operator typed, as the session, with a preview. Open the client with `connect({ writeSql: true })`. A refused statement is OKM1714, and OKM1713 from `readSql()` names the write command in `fields().command` (#1019).
- `okm check` warns OKM2136 when a policy reads a table or a column that the reporting role has no `select` on (#1037).
- `okm partitions maintain <table> --record-dropped` records partitions that 0.12.4 or earlier dropped (#1028).
- `okm push --allow-table-move` moves a table that OKM1827 stopped on (#1011).
- `fn({ dependsOn })` takes a view (#1021).

### 🐛 Fixed

#### Partitions

- `okm partitions maintain` with `then: "drop"` records the partitions it drops, so `okm check` no longer asks for them, and the next run finishes one that stopped halfway. `okm migrate apply` and `okm push` skip the key and index steps on a partition that `retain` detached or dropped, and print its name (#1028).
- An index on a partitioned table can be added, changed, and dropped with `okm generate` and `okm push`, also in the migration that partitions the table. Before, adding one failed, and a drop was recorded as applied while the index stayed (#1031).

#### Functions and policies

- A table whose default, check, generated column, or index calls a declared `fn()` is created after it, and a function that reads a view is created after the view, in migrations and `okm push`. Two objects that need each other and cannot be created in parts are refused with OKM1026, which names both (#1021).
- A signed session handle and `tenancy.tenant` work inside any `okmodel/expr` helper in a policy, and in a view of any namespace (#1025, #1034).
- A counter `when` written with `okmodel/expr` helpers is printed in its trigger instead of `#0`, and a `sql` fragment inside `or()` or `and()` is printed as SQL. `okm generate` and `okm push` now repair a database or a snapshot in which 0.12.4 stored the `#0` (#1034, #1041).
- A restrictive policy on an `rlsTenancy` table can be changed without `--ack OKM1550` (#1027).
- `okm migrate apply` grants a function with an argument such as `varchar(20)` or `numeric(10, 2)`, and grants it again after a migration drops and creates it. `okm doctor` reports a lost `EXECUTE` grant for every argument type, and `okm check` reads the comment of each overload (#1032).

#### Differences on a clean project

- A table with the same name as a declared table in another schema no longer stops `okm check`, `okm push`, or `okm pull`; it is left in place. `okm push` no longer moves a table that OKModel never declared into the schema a `namespace` names (#1011).
- A table or column rename no longer rewrites unchanged comments, and removes the comments the schema removes with it. A rename that would change a name a counter series is written with is refused with OKM2122 (#1014).
- `okm generate` writes the text of your schema, not PostgreSQL's reprint, also when a database answers, and renaming a column to a name PostgreSQL has to quote no longer recreates the checks, indexes, and generated columns that use it (#1026).
- `okm check` no longer reports a partial index with `in (...)` or `not in (...)` on a `varchar` column as drift (#1027).
- `okm check` accepts a column default that names its enum with a schema, and `okm check` and `okm push` accept an index that names its default operator class and functions with arguments such as `timestamp` or `varchar(20)`. `auditDdl()` works when `roles` has no `reporting`, and a policy that calls a function keeps that link when the config renames its role (#1029).
- A schema with a sequence column can be connected more than once, and after `describe(schema)`, without OKM1520, and a table shared by two schemas with different casing prints each schema's own column names in generated expressions (#1033).
- `okm check` and `okm migrate verify` no longer report drift for a function or procedure argument default, and `okm check` no longer asks again for the comment on a function in another namespace. SQL that names a managed enum, domain, composite, or range with its schema works in checks, partial indexes, policies, trigger conditions, and generated columns (#1032, #1035).
- `okm migrate verify --provision` passes for a signed session, and ignores roles that are not the project's (#1038).
- `okm migrate verify` no longer asks for a migration that `okm generate` does not write (#1039).

#### Changes of a type, a table, or a column

- Dropping a table or a column no longer drops its sequence a second time, and a plan that removes a sequence but keeps its column drops the default first (#1015).
- `okm migrate apply` can change a column's type, or rebuild a generated column, when a policy, a generated column, a trigger, a view, or a `begin atomic` routine reads it (#1036).
- `okm push` changes a column type under a policy that did not change (#1038).

#### Roles and limited logins

- `connect()` without `.okm` no longer fails with OKM1520 on a current database when `roles` uses names other than the keys, or the schema has `guardDdl` with `Guard.roles` or a materialized view below PostgreSQL 17 (#1013).
- A migration role with no `CREATE` on the database can apply and push into a schema that already exists; a schema it cannot create is refused before any step (#1016).
- A migration or `push` that takes `PUBLIC` off a routine it creates or replaces, every security definer included, no longer needs `--allow-protected`, and OKM1850 says whether the statement is a grant or a revoke and names the object (#1017).
- An application that is already deployed can restart after an `expand` migration with a limited role. A role that cannot read `okm_history` gets OKM1825 with the missing grant, not OKM1520, and `okm pull` no longer counts grants on OKModel's own ledger tables (#1022).
- A `noinherit` member of the migration role can run `okm check`, `generate`, `push`, `migrate status --drift`, `migrate verify`, `migrate baseline`, `migrate resolve`, and `partitions maintain` (#1037, #1038).
- A `U&"..."` spelling of `PUBLIC` in a migration needs `--allow-protected`, like `public` (#1037).

#### Runtime and typing

- Every `okmodel/expr` helper that reads a column takes the handle a table callback gives, such as `setweight(c.doc, "A")` and `extract("year", c.at)` (#1012).
- A named watch on `unscoped()` delivers every tenant's changes under `rlsTenancy`, `unscoped()` can make typed writes to `global()` tables there, and row handlers and `From.snapshot` on an unscoped consumer no longer fail with OKM1704 (#1018).
- `describe()` names the Postgres schema a table declares with `namespace`, and its `startupHash` is the one the database holds for such a schema (#1030).
- A `watch()` on a client of `testing()` is pushed a write again instead of polling, and `expectQueries` counts a statement sent through `stream` (#1039).

#### Messages

- `okm check` and `okm push` print the exact `drop index` statement for an INVALID index and the step that rebuilds it. The docs in the npm package name the version each feature first shipped in, the same as the handbook (#1020).
- A failed `okm push` says to run `okm push` again (#1029).
- OKM1522, another command holds the apply lock, no longer names a command that runs on another database of the same server (#1011).

## v0.12.4 — 2026-12-28

This patch release fixes migrations across namespaces, partitions, roles, and generated columns, so that a clean project shows no difference; adds search that finds rows with any of the words, and text search configurations declared in the schema; and verifies a signed session once per call on a read. Some upgrades need a migration or a step by hand: read the upgrade notes first. No floor moves: Bun 1.5.0, postgres.js 4.2.0, `@neondatabase/serverless` 1.2.1, and PostgreSQL 15 to 19 stay as in 0.12.3. Known limits: with a `noinherit` login, `okm generate` on a partitioned table and `okm check` with a view still need more rights. That is planned for 0.12.5.

### 💥 Breaking Changes

- Upgrade: a schema with signed sessions gets one `expand` migration that replaces its context functions. Run `okm generate` and apply it before the new application version starts (#985).
- Upgrade: a database kept with `okm push` rebuilds, once, each index with an expression that 0.12.3 built without part of its declaration: a column key, an operator class, an order, `with`, or `where`, on btree indexes as well as GIN and the others. Run `okm push` once. An index built by `okm migrate apply` is not rebuilt (#974).
- Upgrade: with `roles.reporting`, a policy with no `to` that covers SELECT now applies to that role too, and the next migration has one `alter policy` for each. Run `okm generate` and apply it. Such a policy also binds `unscoped()` on the read-only client, so write `to: "app"` for a console that must see every row, and the reporting role needs `select` on each table a policy's subquery reads (#1002).
- Upgrade: a schema with a domain over a range, its multirange, or an array of either gets one migration with no SQL, because the range is now in the catalog. Run `okm generate` and apply it before the new application version starts (#1001).
- Upgrade: a table that an earlier version converted to a partitioned one has its foreign keys, checks, and exclusion constraints on the first partition only. The upgrade does not add them and `okm generate` reports no changes. Run `okm check`, which prints an `alter table` for each one, and run those statements yourself, each on its own and in the order printed. A foreign key is added to each partition `not valid`, validated while writes go on, and then added to the table; a check is validated while writes go on; an exclusion constraint is built while the table is locked (#1005, #1009).
- Upgrade: to rotate a signed-session key, run `okm migrate apply` before you deploy the application that adds the key, and after the deploy that drops one. The documented order was the reverse and broke a live app (#967).
- Upgrade: with `roles.reporting`, a generated `tsvector` whose source columns that role can read gets one `grant` in the next migration (#979).
- Upgrade: with `auditDdl()`, `object_identity` is now nullable and the next migration drops its `not null` (#983). With `guardDdl` or `enableRls`, run `okm generate` and apply the migration to update an existing database (#988).
- `compositeTenancy()` now enforces `unscoped: false`: `unscoped()` on such a table, and `adhoc()` on such a schema, are OKM1703, where the option was ignored and the call read and wrote every tenant (#993).

### ✨ Added

- `search`, `matches`, and `relevance` take `match: "any-word"`, which finds rows with at least one of the words. Every ranked search now parses the query once per statement instead of once per row on a generic plan (#973).
- `searchLanguage()` from `okmodel/pg/search` declares a Postgres text search configuration in `schema({ searchLanguages })`. A change to its mapping rebuilds the generated columns, indexes, constraints, and materialized views that read it, and `okm check`, `okm pull`, and `okm migrate verify` know it (#1007).
- `testing()` runs a schema with row security and a signed session with no setup, as a role that owns nothing, and takes `with`, the caller to act as. `connect()`, `createClient()`, and `testing()` use `schema({ session })` when no `session` is passed (#980).
- `adhoc()` runs on a column or composite tenancy when the read-only client is `unscoped(reason)`; the root client and `for()` are still OKM1702 (#987).
- `fn()` takes `parallel: "safe" | "restricted"` (#985).
- `okm check` warns OKM2134 when the reporting role cannot search a generated `tsvector` (#979), and OKM2135 on a SELECT policy that applies to `app` and not to that role (#1002).

### 🐛 Fixed

#### Namespaces

- A `sequence().column()` on a table with `namespace` is created in that schema, so `okm migrate apply` and `okm push` work, and a moved table keeps its sequences. Counter series work there too (#975).
- A trigger calls its function in the function's own namespace, so a table and its trigger function can be in different ones, and `check`, `migrate verify`, and `pull` read it (#976).
- `testing()` creates a table with its own `namespace` in that schema, and `close()` drops it, series counters included (#982).
- A change to an existing table with a `namespace` runs against that schema, not `public`, and a `without overlaps` primary key added to an existing table keeps the overlap rule. A key that an earlier version added without it is not repaired: `okm check` keeps reporting it (#992).
- A table with a `namespace` can use enum, domain, composite, range, and multirange types, capitalised or not: each statement names the type with its own schema (#994).
- A view, materialized view, or `BEGIN ATOMIC` function can read a table in another schema: `generate` no longer fails with "relation does not exist", and `migrate verify` no longer reports OKM1547 for it (#999).

#### Partitions

- A table keyed only by `id` converts to a partitioned table, the rows stay, and each `unique` covers the whole table, not only the first partition (#981).
- A conversion puts foreign keys, checks, and exclusion constraints on the partitioned parent, so every partition enforces them, and a table with a foreign key to itself can be converted. An exclusion constraint there needs PostgreSQL 17; on 15 and 16 the conversion is refused with OKM1932 before it locks the table (#1005).
- A `unique`, a primary key, and a foreign key can be added or changed on a table that is already partitioned: each is built on every partition first, and the table then adopts it. Before, `okm migrate apply` and `okm push` failed on the `unique` and the primary key on every major, and on the foreign key on PostgreSQL 15 to 17 (#1009).

#### Roles and signed sessions

- `okm push` writes the signing keys of a signed session, so scoped statements work after a push; before, every one was refused (#970).
- A policy can use `includes()` on a `text[]` handle of a signed session, or on a `call()` with an array result; `okm migrate apply` failed. A `call()` without an array result builder is now OKM1120 (#971).
- Search on the read-only client works with a generated `tsvector`, where it was always `forbidden`, and a column that a migration drops and adds keeps its grants (#979).
- A `noinherit` login can run `migrate apply`, `migrate status`, and a fleet again after the first run, `okm push` creates the schema and the ledger as `roles.migration`, and `okm migrate apply --fleet` writes signing keys, required rows, grants, and partitions on databases with nothing pending (#1004).
- A signed session refuses a malformed context with reason `signature`, not `key`, and an operator on the caller's `search_path` can no longer blank a claim of a valid one (#985).

#### Differences on a clean project

- `okm check` and `okm push` no longer rebuild an expression index on every run, and `okm push` no longer drops a column key, operator class, order, `with`, or `where` from one (#974).
- `migrate verify` passes on a function or trigger condition that names its schema in quotes, `check` and `push` no longer revoke a `USAGE` held only through `PUBLIC`, `brin`, `spgist`, and `hash` indexes with a non-default operator class are not rebuilt, and `find` and `aggregate` views with time, `varchar`, `numeric`, or `sum` columns no longer fail with OKM1020 (#1003).

#### Keys, types, and generated columns

- Changing a primary key or `unique` keeps the old key until the new index is built; before, the table had no key for the whole build (#991).
- A migration creates a type before a statement that names it and drops it after the last one that needs it, and a column can change from one enum, composite, or range to another (#997).
- A new expression on a stored generated column is not a dropped column: on PostgreSQL 15 and 16 it needs no `--ack OKM1512` or `--allow-data-loss` and keeps the unique and check constraints, and on 17 and 18 `push` and `check` set it in place (#1006).
- A range, domain, enum, or composite used only by another type is created, and `okm pull` writes it inside that type (#1001).

#### Extensions and row level security

- `okm migrate apply` works when an admin installed a declared extension first. An installed one in another schema or version that the migration role cannot change is OKM1814 before anything runs (#978).
- Removing a table with row level security writes a migration that applies, and a plan that renames a table no longer forgets the row security of the others (#986).

#### Event triggers

- `auditDdl()` records `GRANT`, `REVOKE`, and `ALTER DEFAULT PRIVILEGES` instead of failing them (#983).
- `guardDdl` with `Guard.roles` and `schemas` refuses a non-member's drops, grants, and revokes there, and `enableRls` covers tables made inside `CREATE SCHEMA`, moved in with `SET SCHEMA`, or renamed in with their schema (#988).

#### Runtime

- A failed `adhoc()` that the caller catches no longer stops a Node process with an unhandled rejection, nor does a cancelled Neon WebSocket `batch()` leave one (#977).
- `compositeTenancy()` no longer repeats a tenant key that a `unique` or `primaryKey` already names (#993).
- `testing()` on PGlite takes a schema with a generated column written with an `okmodel/expr` helper, and `describe()` writes that column's SQL (#995).

### ⚡ Performance

- A large read on postgres.js holds less memory: 200,000 rows of 1 KB with 10 columns grow the process by 427 MB instead of 839 MB on Bun, and by 352 MB instead of 781 MB on Node (#984).
- A signed session verifies its context once on a point read instead of twice, and queries under its policies can use parallel workers; a point read went from 0.89 ms to 0.83 ms (#985).
- The first call of a `connect()` client on postgres.js takes one connection and no extra round trip: over a link with 10 ms each way, a first `find` went from 141 ms to 118 ms, and from 141 ms to 117 ms on a table with an enum column (#990).
- `with().for()` is 51% to 85% faster across 5 to 60 tables, and signing a session context 60% to 79% faster. `db.table()` with a name such as `"toString"` now throws OKM1120 (#996).

## v0.12.3 — 2026-12-23

This release adds signed session context, a read-only client with `adhoc()`, a `namespace` option per table, and tenants on every feed change; named watches run behind poolers and on PGlite, a scoped read takes one round trip on postgres.js, node-postgres, and Neon WebSocket, and several isolation and correctness bugs are fixed, the 0.12.2 known limits included. It has breaking changes and needs a migration on upgrade. One floor moves: Bun 1.5.0 is the minimum (was 1.4.4). Node, postgres.js 4.2.0, `@neondatabase/serverless` 1.2.1, and PostgreSQL 15 to 19 stay as in 0.12.2.

### 💥 Breaking Changes

- Bun 1.5.0 is the minimum and tested Bun (`engines.bun >=1.5.0`); `okmodel/pg/bun` refuses an older Bun with OKM1947 (#917).
- Upgrade: run `okm generate` and apply the migration before the new application version starts. Depending on the schema it replaces generated RLS policies (#928), watch feed trigger and function bodies (#934, #943), and watch triggers (#946), adds `okm_feed_leases` (#941) and `okm_via_mark` triggers (#943), and adds grants (#931, #948). A `via()` change written by an old trigger has no tenant and reaches no scoped consumer; old feed rows are not migrated (#943). Rows that moved to another tenant through a `via()` parent before the upgrade are not repaired (#946).
- Upgrade: a database with a watch feed needs `okm_feed_leases` before the new runtime runs a named watch. During a rolling deploy an old process and a new one can both deliver the same batch, because the new one does not read the old process's advisory lock. OKM1936 is removed (#941).
- Upgrade: run `okm migrate apply` once, also when nothing is pending, to record the schema's tenancy. `okm_meta` now holds 2 rows (the second is `id = 'tenancy'`), so a query that assumes one row needs `where id = 'head'`. `catalogHash` changes for every schema with `watch.feed`, and no longer depends on table order (#947).
- `FeedChange.tenant` is the scope object `db.for()` takes (`{ tenantId }`) instead of the stored string (#943).
- On a schema with tenancy, class `raw(handle, Class, "read", …)` and `countOnly` need `trusted(client, reason)` or `unscoped(reason)`, like typed raw (OKM1702). Before, a subquery or join in the fragment read every tenant (#930).
- A session with `role` runs every unit as that role, root-client calls on global tables included, where those calls ran as the login. A committing procedure can no longer run through such a client (OKM1551) (#948).
- A committing procedure on a client that sets session settings or a tenant is refused with OKM1551 before anything is sent, where Postgres answered 2D000 (#948).
- A 42501 refusal is a `forbidden` error (403) with a `privilege`, `policy`, or `returning` reason; its kind and code were `driver` (#920).
- `connect()` refuses, with OKM1806, a connection whose `DateStyle`, `IntervalStyle`, or `extra_float_digits` would corrupt a date or time, interval, or real or double column in the schema, and names the fix (#923).
- A logical-replication subscriber is unsupported: the client's first call is refused with OKM1957, writes included, and a topology replica that is a subscriber gets no reads (#952).
- `memberOf` takes a `roles` key or a `pg_` role; a declared SQL name is OKM1910 (#931).
- A trait's `sealed` keys are not in the insert and update types, and a `.generated()`, `indexes`, `checks`, `unique`, or `foreignKeys` callback that reads a column the table does not have is OKM1060 instead of printing `null` (#927).
- `and([])` throws OKM1120 instead of printing invalid SQL (#918).
- The public `SessionContext` type does not carry the internal `vetTrusted` and `openReadOnly` hooks (#952).
- `close()` now ends what is still open after 5 seconds. A statement that runs longer than that during `close()` is cut, on a healthy connection too: a read rejects with OKM1805 and a sent write with OKM1402 (outcome unknown). Before, it could finish: `close()` waited for it on node-postgres and Neon WebSocket, and returned while it kept running on Bun.sql and Neon over HTTP; postgres.js already cut it at 5 seconds. A running `watch` or `listen` handler shares the same 5 seconds, then nothing more is delivered to it, where `close()` waited for it however long it took. `stop()` on a subscription still waits without limit (#959).

### ♻️ Changed

- Under `prepared: named()` on `okmodel/pg/bun`, class raw and typed raw statements run named, and typed calls are named whatever their column types are. A raw statement with a scalar `json` or `jsonb` parameter stays unnamed, and at most 128 of the 512 shapes are raw. `statements().unnamedBecause` drops `column-type` and `result-type` and adds `first-call`, `describing`, `parameter-type`, `describe-failed`, and `raw-cap`. In `iso` mode a BC `timestamptz` reads as UTC ISO text (#950).
- A scoped read on postgres.js, node-postgres, and Neon WebSocket is sent as one unit, so under `prepared: named()` it runs unnamed and `statements()` does not count it, `timeout` and `signal` cover the whole unit, and a parameterless raw read refuses a second command in one text (42601) (#951).
- Runtime SQL names every table with its schema, so the first `search_path` schema no longer has to be the namespace; OKM1804 is left for Neon over HTTP only (#934).
- `okm migrate plan` and `okm generate` count the rows that would fail a new foreign key or check and list sample keys, and `okm migrate apply` counts again and stops before the first step (OKM1560, nothing changed). The NOT NULL check step is class `contract`, and the foreign key lock line names both tables (#925).
- A role granted any privilege on an object also gets `USAGE` on the object's schema, `okm roles apply` keeps the `inherit`, `set`, and `admin` options of an existing membership in step, `okm roles status` lists them, and `okm check` warns OKM2133 (`inherited-privilege`) (#931).
- `okm check` fails on a publication that includes an `okm_*` table (OKM1807), warns on a subscription that feeds the schema (OKM1808), and reports a disabled `okm_watch_*` trigger (#934).
- A statement that touches no row no longer notifies, and a floor run is skipped when the database has not moved (`stats.skips` counts them), so work that becomes due without a write needs its own timer. A changed trigger plans as one `create or replace trigger` step (`replace-trigger`, `expand`). Moving a parent of a `via()` table to another tenant sends the old tenant a delete and the new tenant an update for each child (#946).

### ✨ Added

- Signed session context, `sessionSettings({ signed })`: RLS tenancy resists a raw `set` of tenant settings. `hatches` limits `unscoped()` and `trusted()` by caller kind (OKM1703), a table takes `unscoped: false`, and `rlsTenancy().tenant` prints the policy's getter (#928, #930). A signed session refuses, with OKM1710, an app role that can read or write `okm_session_keys`, a login with `role` that can read it, and a startup before `okm migrate apply`; `okm doctor --production` and `okm check` report it (#935, #948).
- `connect({ readOnly })` opens a read-only client that works with a `BYPASSRLS` login through a view role, with `adhoc()` for typed-in SQL (OKM1711, OKM1712, OKM1713) (#948).
- A `namespace` option on tables: one config and one ledger across schemas. `check`, `push`, `baseline`, `partitions`, the fleet, and `okm pull` read every declared namespace; a namespace that already holds `okm_meta` is refused with OKM1826 (#936, #940).
- A named `watch` runs on PGlite, on `max: 1`, and behind transaction poolers, and holds no connection; a crashed consumer is replaced after 15 s (#941).
- `watch` pushes behind Neon's pooled host and Supabase's transaction pooler with no `listen` option (#939).
- Feed changes from `via()` tables and cascaded deletes carry their tenant, and row handlers get it as `ctx.tenant` (#943).
- A `watch()` wake handler and `listen` receive `wake.cause`: `"start"`, `"notify"`, `"reconnect"`, or `"floor"` (#946).
- `okm pull` writes `columnTenancy`, `compositeTenancy`, `global()` reasons, and `via()` for every tenant table, from the record in `okm_meta`; a role that cannot read it gets the OKM1825 notice with the grant (#945, #947, #952).
- A policy `using` or `check` can call a function declared in `schema({ functions })` with a typed `fn()` call; an undeclared function is OKM1938 (#926).
- `or([...])` in `okmodel/expr`, for policies and index predicates (#918).
- `trait()` takes `indexes` and `meta` (#927).
- `schemaTables(app)` and `filtersJsonSchema()` in `okmodel/validate` give schema facts without a live table (#913).
- Errors from a failed call show your line first: on Node always, on Bun when `connect({ warnings })` is set, and for `watch`, `listen`, and `stream()` (#922, #952).

### 🐛 Fixed

- A scoped rows watch on a `via()` table no longer receives `delete` for another tenant's keys (#943).
- Live reads on one client no longer share rows across different filters, session roles, or schemas, and a Date-only update is delivered; `bigint: "bigint"` live reads work (#912).
- A database or role `DateStyle` no longer changes date and timestamp reads on postgres.js, node-postgres, or Neon WebSocket; `timestamptz` offsets with seconds decode, `searchPath` is kept when the URL has `?options=`, and a NULL array element decodes to `null` (#923).
- An open Bun.sql transaction no longer fails with `08006` / OKM1401 when another pool connection closes, and a positive `timeout` cancels the running statement instead of failing with OKM1111 (#915).
- Bun.sql `prepared: named()` checks the endpoint on the first named call and turns itself off, with one warning, behind a pooler that does not track statements; before, two processes could run each other's statement (#933).
- On a topology client a watch no longer stays in poll when a standby refuses the delivery ping and `db.statements()` reports counters; views over unlogged tables are read on the primary at once, and a `notify: false` live read wakes on included tables that push (#924).
- A node-postgres watch listener reconnect gives up after 5 s and retries (#952).
- A generated expression is rewritten before the column it stops reading is dropped, `okm migrate resolve <step> applied` records a step whose DDL already exists, and `okm check` passes on a policy with a subquery (#944).
- A switch between signed and unsigned session context replaces the policies before the getters are dropped, `WITH CHECK` included. A database that switched with an earlier build of this release keeps the old `WITH CHECK` on `app.tenant`; `okm check` reports it (#944).
- `okm migrate verify` no longer fails with OKM1547 on a policy that calls a function in another schema, a function body change no longer recreates the policies that call it, and `fn({ namespace })` is honoured under a non-`public` namespace, which changes the catalog hash of such schemas (#926).
- `validators(app)` reports `required` and null refusals for trait columns, follows `defaults: { bigint, numeric }`, reports `hasDefault` for trait defaults, and `filters()` refuses a hidden trait column (#913, #914).
- A uuid decode error names the column and hides the value, and a non-string for a uuid column is OKM1210 naming the field (#921).
- `close()` returns when the server stops answering in the middle of a statement, on node-postgres, Neon, postgres.js, and Bun.sql, and with a stuck `watch` or `listen` handler; before, it could hang. The client's own startup check and `watch` reads get 1 second, your statements and handlers 5, then the connection is ended. `close()` resolves after the sockets it ends have closed. A pool you passed in stays open, and its statements still run (#959).
- On PostgreSQL 15, which has no inherit option on a grant, the OKM1712, OKM2133, and OKM1910 hints and `okm roles apply` name `alter role <login> noinherit` (it stops the login inheriting from every role) instead of only `with inherit false` or `inherit: false`, and `okm check` drops OKM2133 for a role set `NOINHERIT` (#955).
- On any adapter, `tx()` could throw "current transaction is aborted" instead of the error that aborted the transaction, because Bun can run the callbacks of two `import()` calls of one module out of order; every lazily imported module is now loaded once per process (#963).

### ⚡ Performance

- A scoped read (RLS, session settings, signed context, session role, or `readOnly`) takes one round trip instead of four on postgres.js, node-postgres, and Neon WebSocket; Bun.sql and PGlite are unchanged (#951).
- Generated RLS policies wrap the setting read in `(select …)`: a count of 10,000 of 100,000 rows went from 40.7 ms to 7.7 ms (#928).
- `okid()` takes about 72 ns instead of about 494 ns (#929).

## v0.12.2 — 2026-12-18

This patch release makes replica reads safe (a replica gets reads only while it is a proven standby of the primary, a failure only a replica has retries once on the primary, and unlogged tables are read on the primary), stops named prepared statements from colliding across processes behind PgBouncer, adds path-key route shapes to `validators()`, and cuts scoped calls from 5 to 4 round trips. No floor moves: Bun 1.4.4, postgres.js 4.2.0, `@neondatabase/serverless` 1.2.1, and PostgreSQL 15 to 19 stay as in 0.12.1. Known limits: under a topology `db.statements()` shows zeros, and the watch delivery self-test `NOTIFY` and a view over an unlogged table try the replica first and then retry on the primary; both are planned for 0.12.3.

### ♻️ Changed

- A replica gets reads only while its probe sees `pg_is_in_recovery()` true and the same `system_identifier` as the primary. A promoted replica, a server of another cluster, and a logical-replication subscriber get no reads, and the client warns once for a foreign one. When the role cannot run `pg_control_system()` (`42501`, or no such function), it warns once and keeps using the replica (#907).
- A read that fails on a replica in a way only a replica fails is retried once on the primary, and `onRoute` reports it with a new reason: `fallback:recovery-conflict` (`40001`, and `40P01` raised by `CheckRecoveryConflictDeadlock`) or `fallback:replica-refused` (`25006`, `0A000`, `55000`, `42P01`). A `25006` retry counts as a write for the session watermark. `route: "replica"`, `db.route("replica")`, the later batches of a stream, and `fallback: Fallback.error` keep the replica's error (#907).
- A table declared `unlogged` is read on the primary without trying a replica, reported as `fallback:unlogged` (with `fallback: Fallback.error` the read is refused) (#907).
- A live read (`watch` and `until`) listens on every table its statement reads, includes at every depth too, where it listened on its own table only and left `state` at `"push"` while a change on an included table waited for `maxLag`. When an included table has no push, `state` is `"poll"` and the subscription warns once with the fix (#903).
- Named statements on node-postgres and Neon are named `okm_<random>_<n>` per pool. The old per-process `okm_<n>` was the same in two processes behind PgBouncer in transaction mode, so one process's `Bind` could run the other's statement and change the wrong rows. postgres.js and Bun.sql already carried a random part. At most 512 shapes per pool (and no text over 16 KiB) run named on postgres.js, node-postgres, and Neon, past that a call runs unnamed, and a refused name (`42P05`, repeated `26000`) turns naming off with a breaker and one warning on every adapter. `db.statements()` now reports on postgres.js, node-postgres, and Neon (#899).
- The client-level schema hook context now carries `session`; the `rls` tenancy and `sessionSettings` hooks arm the pool there (#901).

### ✨ Added

- Path-key route shapes on the `validators()` result: `key()`, `updateBy()`, `insertIn(map)`, and `scope(map)`, for routes such as `PATCH /tasks/:id` that carry a key in the path and the fields in the body. Keys are read by param name from the path and coerced from text, and the JSON Schema marks each with `x-okmodel: { in: "path", param, column }`. A key must cover one whole unique key (the primary key, a unique constraint or index; a partial unique index counts only when its predicate is the `archivable()` filter), otherwise OKM1104; any other mapped column that is not a foreign key is OKM1120. New types `PathField`, `RouteApi`, and `RouteValidator` come from `okmodel/validate` (#908; the docs name the result `shapes`, #904).

### 🐛 Fixed

- A `numeric` or `numrange` column holding `NaN`, `Infinity`, or `-Infinity` is read; before, the read failed with OKM1210 and printed the stored value. A write of those values is still refused (#898).
- A primary insert position that ends exactly at a WAL page header is read as its page start, so an up-to-date replica is no longer seen 24 or 40 bytes behind and the read no longer falls back to the primary (#900).
- Grants on views, materialized views, functions, and procedures placed in a namespace by `defineConfig({ namespace })` move with the object; they were lost, and `okm check` saw no drift (#900).

### ⚡ Performance

- A scoped call (`rlsTenancy`, `sessionSettings`, a replica read under either) takes 4 round trips instead of 5: `COMMIT` and the session clear go in one message. A two-statement `db.batch()` takes 4 instead of 5 (#905).
- Table handles are built on first use. A derived client over 200 tables takes about 72 µs instead of 143 µs, and over 200 archivable tables about 80 µs instead of 7.4 ms (#901).

## v0.12.1 — 2026-12-16

This patch release fixes two correctness bugs in 0.12.0 (includes sharing a cached plan across different include trees, and statements still running when a transaction ends), returns includes at every depth, turns a silent data loss beside a nested `tx()` into OKM1956, and keeps stored values out of decode errors. No floor moves: Bun 1.4.4, postgres.js 4.2.0, `@neondatabase/serverless` 1.2.1, and PostgreSQL 15 to 19 stay as in 0.12.0. Known limit: a `numeric` or `numrange` column that holds NaN or Infinity cannot be read; the read fails with OKM1210 and the message prints the stored value without naming the column. This is the same in 0.12.0 and is planned for 0.12.2.

### ♻️ Changed

- A morph include nested under a to-one include is now OKM1120, the same as under a to-many include; it used to run the join and drop the result without an error (#892).
- A nested `tx()` that rolls back after the enclosing transaction ran statements beside it now makes the enclosing `tx()` reject with OKM1956 and roll back; 0.12.0 committed without those rows and reported nothing. An enclosing client that only reads beside the nested `tx()` gets OKM1956 too. Sequential code (each nested `tx()` awaited before the next outer statement) is not affected (#896).

### 🐛 Fixed

- The plan cache keys on the whole include tree, so two calls with different includes no longer share a plan and return wrong or missing related rows (#892).
- Includes nested at any depth are returned; the third level and deeper were dropped without an error. A large three-level list costs more than a separate query, as the Shape results page says (#892).
- `tx()`: statements handed to the driver before the callback returns finish before `COMMIT` or `ROLLBACK`, and a statement issued after the transaction ended is refused and never runs on its own, where it used to run in autocommit after a `ROLLBACK` (#893).
- A decode error no longer prints the stored value for `bytea`, `boolean`, `real`, `double precision`, enum labels, `point`, `line`, `bigint`, `smallint`, `integer`, ranges, multiranges, `timestamp`, `timestamptz`, `date`, `time`, `timetz`, and `interval`; it names `table.field` and the type, and a `bytea` error names the `bytea_output` setting (#894).
- `t.inet()` and `t.cidr()` read and write IPv4-mapped and mixed IPv6 addresses such as `::ffff:10.1.2.3`; before, an insert could store the row and then throw on its own read-back, and every later read of that row failed (#895).
- Decode errors for `inet`, `cidr`, `macaddr`, `macaddr8`, and range bounds no longer print the stored value, and name `table.field` (#895).
- Docs: watch `requirePush` (the page said `push`), onRoute `stream:<name>`, and the example version pins now read 0.12.0 (#894).

## v0.12.0 — 2026-12-15

This is the breaking release of the 0.12 line: every idea has one spelling, and a call either does what it says or refuses with a coded error that names the new form. A key, a value, or a form a call does not take is OKM1120 where 0.11 ignored it, a renamed or removed name fails at the call and the message shows the replacement, closed value sets with meaning are frozen constants, and features that cost startup (`watch`, `partition`, `composite`, `rangeType`, `topology`, `named`, `guarded`, `listen`, the row locks) are values you import. The migration tool gains a class guard for protected targets with one SQL lexer, one apply lock per database, and checks of the applied history; a write or transaction whose outcome cannot be known says so (OKM1401, OKM1402, OKM1403) and a transaction stopped with a statement running closes its connection instead of reusing it, on postgres.js, node-postgres, and Bun.sql, wrapped connections included. No floor moves: Bun 1.4.4, postgres.js 4.2.0, `@neondatabase/serverless` 1.2.1, and PostgreSQL 15 to 19 stay as in 0.11.2. The startup graph of a featureless app is about a third larger than in 0.11.2 (93,108 to 127,497 bytes minified and 31,402 to 41,879 gzip, with dynamic imports stubbed), while the total graph with its lazy chunks is unchanged (486,697 to 483,932 bytes minified). Known limits: an edit to an applied migration is caught only by `okm migrate verify`, and deleting the first migration file (`provisioned@0001_init`) is detected by neither apply nor status; a `-- kind:` header is trusted when the SQL matches its pattern, and `DO` blocks and dynamic SQL are not read for the class; `okm check --target replica` is not supported on a hot standby (OKM1896); `okm check --json` on a drifted database is an error document and carries no `applyRefusals`; `batch()` on node-postgres and Bun.sql and a node-postgres `execute` wait for a connection before an abort or a timeout rejects them; with the default `listen()` a failed opener chunk falls back to polling (`requirePush: true` rejects with OKM1934); grant slots of views and functions miss the placement into a namespace that sequence grants now follow.

### 💥 Breaking Changes

#### contracts

- An option a call does not take is refused: an unknown key in the option objects of reads, writes, definitions, storage, traits, indexes, policies, exclusions, observers, topology, `watch`, `listen`, `named`, `.validate()` rules, column-builder options and the CLI config is OKM1120, where 0.11 ignored it (OKM1060 or OKM1061 in some places); OKM1120 is retitled "Option not accepted", lists the accepted keys and the nearest name in its fix, and `schema()` and `table()` keep OKM1060 for an unknown key (#836, #854).
- A boolean or enum option that is not one of its values is OKM1120: `protected: "yes"`, `allowProtected`, `allowPooler`, `allowBlocking`, `find({ route: "moon" })`, `advisoryLock({ route: "moon" })`, `okid({ length: 0 })` (a `RangeError` at the first mint before), `sessionSettings({ key: { requird: true } })`, `connect(target, {})` and `.generated("sql")` or `{ stored: "no" }`; a protected target is no longer loaded unprotected by a typo (#848, #847).
- `connect` refuses a key the driver does not take, `maxx` included, and the one new key `driver` passes a library option through; PGlite refuses `max`, `ssl`, `idleTimeoutMs`, `prepared`, and `listenUrl` (#848).
- `limit` and `offset` that are not whole numbers are OKM1120 where they were OKM1121; `archive()` and `restore()` take only `signal` and `timeout`; a trait with a handle name (`find`, …) is refused at `connect()` and not at `trait()`; a table `computed` key is OKM1120; `orderBy` takes `dir` and not `direction` (#854, #844).
- Eight codes are retired and no longer appear: OKM1030, OKM1051, OKM1061, OKM1110 (now OKM1812), OKM1191, OKM1201, OKM1202, and OKM1604 (now OKM1601); a caller that matched one matches OKM1120, OKM1060, OKM1812, OKM1601, or OKM1860 (#836, #810).
- `okmodel/pg/catalog` no longer exports `installFeatureRefusal`, `loadFeatureRefusal`, `FeatureRefusal`, `MovedBuilderRefusal`, or `FeatureRefusals` (#836).
- Names leave the stable surface: `PreparedMode`; `nodeOf`, `isExpr`, `EXPR_AS`, and `Node` from `okmodel/expr`; `COMMAND_TAGS` and `resolveRoleTokens` from `okmodel/event`; `registeredRoutines` from `okmodel/fn`; `hasCapability` and `readCapability` from the five drivers; and `DriverError` from every driver but `okmodel/pg/postgresjs`; `RowCountMode` no longer includes `"matched"`; `TableOptions.computed`, `TraitDefinition.methods` and `requires`, and `codecs.timestamps` leave the public types (#849).
- A non-list `extensions`, `functions`, `triggers`, `views`, or `sequences` is OKM1120, as is an entry with no `contribute` (a plain `{ name }` was OKM1810) (#849).

#### dialects

- The 44 bare column-builder exports of `okmodel/pg` (`text`, `integer`, `varchar`, `enum`, …) are gone: write `t.text()`, `t.integer()` (#847).
- `t.composite(...)` and `t.range(...)` are removed: declare `composite("address", { … })` from `okmodel/pg/composite` and `rangeType("booking_window", { subtype })` from `okmodel/pg/range`; the catalog hash and the SQL do not change (#809, #836).
- A table option `watch` or `partition` written as a data object is refused: write `watch({ feed })` from `okmodel/pg/watch` and `partition({ … })` from `okmodel/pg/partition`; the catalog hash and the SQL do not change (#808, #836).
- Partition rule words changed: `every` is `width`, `at` is `timeZone`, `from` is `origin`, hash `count` is `modulus`, and retention `keep` is `retain`; child bounds keep `from` and `to` (#845).
- A partition bound is a typed value: an integer key takes a number or a bigint (`from: "1000"` is OKM1932, `from: 1000` is the form), a date or time key a valid ISO string, and `in: ["true"]` on a boolean key is OKM1932; an integer past its width, a date that is not a day, a `numeric` that does not fit, and a non-uuid are OKM1932 where the server answered 22003, 22008, or 22P02 at apply; an unknown `partition()` option is OKM1120 (#833, #837, #841).
- Sequence words changed: `at` is `timeZone`, the column `by` is `resetBy`, the reset `from` is `origin`, `bucket` `tz` is `timeZone`, and `moves: "refuse"` is `Moves.refuse`; `table({ reference })` is `requiredRows`; the Postgres schema option of `fn`, `view`, `materializedView`, and `extension` is `namespace` (#845, #846).
- Closed value sets are frozen constants and the old string is OKM1120: `deferrable: Deferrable.initiallyImmediate | Deferrable.initiallyDeferred`, `guardDdl({ block: Guard.roles | Guard.drops | Guard.rewrites })`, trigger `enabled: Enabled.origin | Enabled.off | Enabled.replica | Enabled.always`, `fn({ returns: eventTriggerType })` for `"event_trigger"`, materialized `populate: Populate.now | Populate.later`, sequence `moves: Moves.refuse | Moves.renumber`; `MINVALUE` and `MAXVALUE` are frozen and compared by identity, and `archivable({ strategy: "table" })` is removed (#846).
- `t.id({ default: "uuidv7" | "uuidv4" | "none" })` is OKM1060: write `t.id({ default: uuidv7 })` with `uuidv7` from `okmodel/ids` (it stores no database default), `t.id({ supplied: true })` for `"none"`, and ``t.id().default(sql`uuidv7()`)`` for the database function, which still raises OKM1812 below PostgreSQL 18 (#846, #857).
- A trigger is a table trigger or `kind: "event"`: the `"event" in options` sniff is gone, a table trigger refuses `event`, `tags`, `enabled`, and `table`, and an event trigger refuses `on`, `table`, `timing`, `events`, `level`, `updateOf`, `when`, and `referencing` (#857).
- Operator classes on extension indexes are one form: `trgm.gin`, `trgm.gist`, `btreeGin().gin`, `btreeGin().gist`, `btreeGist().gist`, `hstore.gin`, `hstore.gist`, and `ltree.gist` are OKM1120 with the new form in the fix, `index(column.ops(trgm.ops.gin)).using("gin")`; `trgm.ops`, `hstore.ops`, and `ltree.ops` are the frozen classes (#857, #865).
- `okmodel/pg/citext`, `okmodel/pg/btree_gin`, and `okmodel/pg/btree_gist` are removed: use `extension("citext")`, `extension("btree_gin")`, and `extension("btree_gist")`; `t.citext()` stays (#857).
- A bare string is no longer SQL: a domain check, `.defaultSql(string)`, `trigger({ when })`, `fn({ body })`, an exclusion `where`, `q.sql({ query })`, an index expression, and a generated expression take a `sql` template, and ``.default(sql`…`)`` stores an expression where `.defaultSql("…")` did; a literal `.default("hello")` on a text column stays a literal (#847, #857).
- `.unique({ global: true, reason })`, `{ global: "r", reason: "x" }`, and `{ global: false, reason }` are refused: write `.unique({ global: "reason" })`, and `omitDefaults: "reason"` is `{ reason: "reason" }` (#847, #857).
- The key of `unique: { name: [...] }` is the stored constraint name and `okm pull` writes that name as the key; on a database created while that key was ignored the next plan renames the constraint (`{table}_{cols}_key` to the key) and does not drop and add (#847).
- Time precision is `{ precision }` only: `t.timestamptz(3)` and `t.timestamptz("x")` are OKM1120; the tenancy key type `"int"` is `"integer"`; a two-argument `fn` body is refused, write `statements((args, query) => [...])` (#847).
- `onDelete: { setNull }` and `{ setDefault }` are removed: a string is the plain case and `{ action, columns }` the column-list case; `match` is `"full"`; a string `deferrable` is OKM1120 (#847).
- `schema({ codecs })` and `schema({ types })` are refused: `defaults` takes `bigint`, `numeric`, `time`, and `id`; `external(table)` returns a new marked table and leaves its argument unmarked; `okid(21)` is `okid({ length: 21 })`; `manyThrough(table, { through, from, to })` is `manyThrough(table, through, { owner, target })`; `morph(name, targets)` is `morph(targets)` (#857).
- A non-object passed to a column modifier that takes options (`.hidden("yes")`, `.unique`, `.picklist`, `.array`, `references`, `onDelete`), a table `tenancy` value, and a partition entry are OKM1120, as are values that were ignored: `checks` `enforced: "no"`, `.hidden({ filterable: "yes" })`, `fn({ kind: "proc" })`, and unknown keys on `sequence`, `fn`, `trigger`, `view`, `materializedView`, `composite`, `rangeType`, `extension`, the tenancy helpers, `sortable`, and `index().unique`, `.using`, `.with` (#847, #857).
- `okmodel/expr`: `and` takes one array, `and([a, b])`; `isEmpty` throws OKM1120 and names `isEmptyRange` (the `okmodel/pg` `isEmpty(flag?)` where operator stays); an `Expr` passed as `where` is OKM1120 where it returned every row (#847).
- A generated `tsvector` is hidden and filterable: it is no longer in the default row or in an insert's returned row, so select it (#826).
- A table that declares a field rule validates its writes with no schema flag: a rule that 0.11 never checked because `validation` was off now rejects with OKM1200 (#810).

#### adapters

- `ssl` is `Ssl.disable`, `Ssl.require`, `Ssl.verifyCa`, `Ssl.verifyFull`, or `{ mode, ca, cert, key, passphrase }` (PEM text or bytes, never a path) and wins over the URL on the main connection, each replica, and `LISTEN`; `ssl` as a string, `true`, `allow`, `prefer`, or `no-verify` is OKM1120, `connect(pool, { ssl })` is OKM1120, and `ssl` on PGlite or Neon is OKM1120 (#850, #846).
- A connection URL carries a closed list of keys (`sslmode`, `sslrootcert=system`, `channel_binding`, `application_name`, `options`, `host`); `sslcert`, `sslkey`, `sslpassword`, `sslrootcert` other than `system`, `uselibpqcompat`, and any other key are OKM1120; `channel_binding=require` and `prefer` are OKM1120 on node-postgres; `pgbouncer` is stripped, not refused; Neon refuses `sslmode=disable`, any `sslrootcert`, and `application_name` and `options` on `Neon.http` (#850).
- `listenUrl` on `connect` and in config is OKM1120: the option and the config key are `listen` (#850).
- Neon `mode` is `transport: Neon.http | Neon.ws`, and the HTTP client type has no `tx`; `TransactionMode` is `TransactionSupport` (#846).
- Durations are a number of milliseconds or digits plus `ms|s|m|h|d`, and the public `Ms` suffixes are gone: `pause`, `statementTimeout`, `lockTimeout`, `idleTimeout`, and `timeouts.*`, and `--lock-timeout` and `--statement-timeout` take the same grammar; `idleTimeoutMs` and any other unknown key on `open()` is OKM1120 and the fix names `idleTimeout` (#845, #872).
- `connect({ primary, replicas }, { routing })` is `connect(topology({ primary, replicas, routing }), options)` with `topology` from `okmodel/pg/topology`; `ReplicaState` is no longer exported and `replicaState` is not a `TopologyOptions` key; `select`, `consistency`, and `fallback` are `Select`, `Consistency`, and `Fallback` from that entry (#811, #846, #856).
- `prepared: "named"` and `namedMax` are `prepared: named({ max })` from `okmodel/pg/named`; `prepared: "unnamed"` and `prepared: false` are refused, so leave `prepared` out; `prepared: named()` on PGlite is refused (#811, #844).
- A plain function as `onWrite` or `onQuery` is `writeObserver({ … })` or `queryObserver({ … })` from `okmodel/observe`; `connect({ hookm })` is `observe`, and `otel().hookm` is `otel().observe`; the write callbacks `committed`, `rolledBack`, and `unknown` are `onCommit`, `onRollback`, and `onUnknown` (#811, #856).
- Bun.sql no longer sends a raw read again after a lost connection: it fails with `unavailable` and `retryable: true` and the caller decides; only a typed read is replayed (#858).
- A single write whose reply is lost after it was sent is OKM1402 (`outcome_unknown`, not retryable) for a class-`raw` write and for a `CALL`, where it was `unavailable` and retryable and a retry wrote the row twice (#851, #858).

#### runtime

- `.safe()` is removed from every query and write handle: write `await safe(db.notes.insert(body))` with the function from `okmodel` (#820).
- `db.guarded(fn)` is `db.use(guarded(fn))` with `guarded` from `okmodel/calls`; `db.using(name)` on a topology client is OKM1120 and the call is `db.route(name)` (a single-URL client has no `using`, so it is a `TypeError`); `db.safe` and `db.watch` are gone, and a call is a native `TypeError` (#802, #811, #836, #856, #865).
- `db.watch(channel, handler)` is removed: write `listen(db, channel, options, handler)` with `listen` from `okmodel/pg/listen`; `listen` takes no payload, no `until`, and not a transaction (#818, #842, #844).
- `watch` and `listen` take options and then the handler, and a live query is marked by the key `query`: `watch(handler, options)` is `watch(options, handler)`, `watch(query, handler)` and `watch(query, options, handler)` are `watch({ query, …options }, handler)`, `watch(options)` with no handler and `watch(true)` are refused, and `listen(db, channel, handler, options)` is `listen(db, channel, options, handler)`; an unknown key is OKM1120 and a bad argument throws at the call, not on `run()` (#842, #844, #848).
- `watch(name, …)` subscribes by name: `{ feed }` in handler position, an option key in handler position, a string `from`, unknown or empty `ops`, and a truncate with no handler and no `truncate: false` are OKM1120 (#841).
- The poll floor `every` of `watch` and `listen` is `maxLag`; `until(query, { timeout })` is `until({ query, timeout, signal })`; `stream({ batch })` is `stream({ size })`; `routing.maxLag` takes a duration or a byte size and a bare number stays refused (#845).
- Row locks are constants from `okmodel/pg/lock`: `lock: Lock.update | Lock.share`, `wait: Wait.nowait | Wait.skip`, and `version: Version.any`; a write takes `wait` only (#846).
- `tx({ outcome })` words are `tx({ onLostCommit: LostCommit.resolve | LostCommit.unknown })`, and the result words are `committed`, `rolled_back`, and `unknown` on `TransactionOutcome`, `TransactionEvent.phase`, and `resolved`; status `compatibility` strings are `state: Compat.current | Compat.behind | Compat.ahead | Compat.diverged` plus `kind` and `resume`; `MaxFailures.all` replaces `"all"`; `onResync: "restart"` is `Resync.restart`; `push: "required"` is `requirePush: true`; and the table setup `watch({ push: false })` is `watch({ notify: false })` (#846).
- `returning` on every write is `true`, `false`, or a field list and the error names `returning`, not `select`: `insert({ returning: true })` returns the row and `update` and `delete` with `returning: false` return `{ count }`, where they were OKM1120; `{ expect: n }` is `.expect(n)`; `flush(observer)` is `observer.flush()`; `count` and `exists` have no `.required()`, `.all()`, or `.stream()`; `one().all()`, `one().stream()`, and `find().required()` are refused; a to-one `include` takes no `limit`; `delete` takes no `allow` or `validate`; a list `update` takes no `id` with `where`; `arr.append` and `arr.remove` take one element; `one` and `exists` refuse an undefined `where` key (OKM1129); `insert` with `onConflict: "ignore"` on one row is `Row | null` (#844).
- A write refuses `undefined` in a filter: `update`, `delete`, `archive`, `restore`, and the key of an upsert throw OKM1129 before SQL, at any depth, where the key used to be dropped; reads still drop it; `.all(reason)` is the only hatch (#813).
- `page()` breaks ties in the direction of the last `orderBy` column, so a 0.11 cursor for a descending order is OKM1130: start again from the first page (#813).
- `aggregate` list keys `sum`, `avg`, `min`, `max`, and `countDistinct` are OKM1120 (write `select: { name: { sum: "field" } }`, and `{ count: "field", distinct: true }` for a distinct count); `distinctOn` is `distinct: true` or a field list, on `find` and `count`; `count({ distinct: "field" })` is `distinct: ["field"]` (#856).
- `describe(x)` takes only a `schema()` result: `{ catalog }`, an earlier description, and an object with `catalogHash` and `startupHash` are OKM1120, so load stored JSON with `buildCatalog()` from `okmodel/migrate` (#856).
- `testing(driver, { schema, seed, migrate })`: a schema in the first argument is OKM1120, write `testing(open(), { schema, seed })` (#856).
- Validation is declared on the field and the request boundary is one function: the schema and table options `validation` and `style`, the `{ field, $row }` form of the table `validate` option, `app.input`, `app.output`, `app.input.<table>`, and on a handle `insert.check`, `insert.validate`, `insert.pick`, `insert.omit`, `insert.jsonSchema`, `update.validate`, and the Standard Schema members are removed; write `validators(app)` from `okmodel/validate` and use `api.notes.insert`, `update`, `row`, and `filters(spec)`; a raw Standard Schema in `.validate([...])` is wrapped with `v.standard(schema)`; `addSchemaHook`, `addSchemaExtension`, `SchemaExtras`, `WithExtras`, and `preloadValidation` are no longer exported (#810).
- A call after `close()` is OKM1805 (`unavailable`, 503, not retryable) on every driver, where Neon and topology raised OKM1120; `await db.close()` before the client connected makes `connected` reject with OKM1805 (#813, #864).
- `timeouts.idleInTransaction` is OKM1849 (`timeout`, 503, not retryable) where it was a retryable bare `timeout`; `toHttp()` of an error that is not an OKModel or driver error answers `Internal error`, 500, and keeps the text in `message`, `log()`, and `cause` (#813).
- `wordSimilar(q)` is `column %> q` and returns what `word_similarity()` selects; `hasKey` and `hasAnyKey` are the `?` and `?|` operators, so a GIN index serves them; `path()` of one object key is `col ->> $n::text` where it was `col #>> $n::text[]`; a literal with a backslash is written `E'…'` (#824, #826, #834).
- The change feed and `close()` say what they do: a key that vanished in an update is a `delete`, `transaction: true` replaces `handler.length >= 2`, `close()` stops table `watch()` and `connect(pool, { listen })` listeners and waits for a running handler, and OKM1935 stops a subscription unless `onResync` is set (#835).

#### tooling

- `baseline`, `provision`, and `ensureHead` take one options object: `baseline({ target, cwd, config, allowProtected, allowPooler, dryRun })`, `provision({ target, … })`, and `ensureHead({ url, … })`; a string in the old place and a `project` key are OKM1120 and the fix names `cwd`; `plan("bad name!")` and `plan({ target })` are OKM1120 (#855).
- CLI flags: `--accept-unverified` is `--allow-unverified`, `--accept-weak-password` is `--allow-weak-password`, `--allow CODE=reason` is `--ack CODE=reason`, `raw sync --check` is `--dry-run`, `okm pull --schema` is `--namespace`, `okm migrate apply --plan <file>` is `--plan-file`, and `--only` with `--fleet` is `--target`, repeated; an old flag is OKM1895 and the fix names the new one (#855).
- CLI verbs: `okm migrate check` is `okm migrate verify`, `okm ext check` is `okm ext verify`, `okm migrate resolve --applied` and `--retry` are `okm migrate resolve <step> applied|retry`, and `okm agents update --protected yes|no` is a boolean `--protected` (#855).
- A flag a command does not read is OKM1895: `--allow-protected` on `migrate plan`, `pull`, and `migrate check` (`migrate check` still refuses a protected target with OKM1850), `--lock-timeout` and `--statement-timeout` on `okm check`, and `--config` on `init`, `schema`, `schema push`, `driver test`, `protect list`, and `agents` (#849).
- `applyFleet({ allowProtected: true })` no longer skips OKM2211: the option is `allowContractGap`; `fleet.targets` as an array is a record `{ acme: { url, tags, protected } }`; `maxFailures: "all"` is `MaxFailures.all` (#849, #855).
- `okm check` with several targets, or with no target and no `DATABASE_URL`, is OKM1853 and no longer prints `skipped` and exits 0; `--lint-only` prints `ok (lint only)` and opens no database; `--fill` without `--target` is OKM1853; `okm doctor` no longer prints the schema comparison (`drift:` and the no-`okm_meta` notice), which stays on `okm check`; `okm check` refuses an invalid `namespace`, `timeouts.*`, `fleet.parallel`, and an unknown role or target key (#849, #854, #855).
- An unknown `okm init` or `okm agents` enum value is OKM1120 with the accepted set, not `error invalid:` (#855).
- `okm pull` refuses a pooler URL with OKM1854 unless `--allow-pooler` or `allowPooler` is set (#826).
- A plan that changes a `timestamp` or `timestamptz` zone casts with `at time zone 'UTC'` and says so in the step header, a foreign key add says `SHARE ROW EXCLUSIVE`, and `NOT VALID` and `VALIDATE` are two journaled steps, so the SQL and the hash of those plans change; the volatile-default add-column plan ends in a `set-not-null` step of class contract where it was expand; plan files written before are still accepted by `okm migrate verify` and `apply` (#821, #825).

### ✨ Added

#### contracts

- `db.use(guarded(fn))` with `guarded` from `okmodel/calls` refuses a call before its statement is built: `fn({ kind, method, table, scope })` throws to refuse and what it throws reaches the caller unchanged; the guard rides `for()`, `unscoped()`, `with()`, `tx()`, presets, and a second `guarded()`, and covers `batch`, `watch`, `advisoryLock`, `notify`, procedures, typed `raw`, and class `raw`; `scope` is a frozen `{ tenant, unscoped, trusted }` built from the session, with `trusted` only for typed `raw`; `okmodel/calls` exports `Call`, `CallKind`, `CallGuard`, and `callKinds`, and a method it does not name is a `write` (#802, #852).
- `db.use(feature)` is the one method that takes a client feature, and `okmodel/pg/topology`, `okmodel/pg/named`, `okmodel/pg/lock`, `okmodel/pg/watch`, `okmodel/pg/listen`, `okmodel/pg/partition`, `okmodel/pg/composite`, `okmodel/pg/range`, and `okmodel/calls` are new entries, so an app that does not call a feature loads none of its files and a single-file bundle does not inline it (#808, #809, #811, #818, #846).

#### dialects

- A partition key can be an expression, `partition({ by, key: lower(col<string>("city")) })`; a mix of columns and an expression, and a primary key or unique constraint on such a table, are OKM1932; pruning needs a query that repeats the expression (#840).
- An entry of the explicit partition map can carry `partition` and `partitions` for one level of sub-partitions, with grandchildren named `{table}_{suffix}_{suffix}`; a third level, a managed `every` rule, or a hash sub-partition is OKM1932 (#840).
- A column in both the primary key and the partition key can change in `update` when `where` pins its current value, otherwise OKM1190 says so; `onConflict.update` on a partition-key column is refused before SQL, a `no_partition` error (23514) names the key and the value, and a 40001 is kind `serialization` so `tx({ retry })` runs it again (#840).
- Partition bounds are checked against the key column type before any SQL, by the one function the SQL writer also uses: overlapping ranges (naming both partitions), a list over two columns, a range tuple whose length differs from the key columns, `null` in a range bound or on a `NOT NULL` key, and an exclusion on a partitioned table with a declared `minPostgres` below 17 are OKM1932 or OKM1812; `MINVALUE` and `MAXVALUE` are exported from `okmodel/pg/partition` (#833, #837).
- `table({ storage })` takes `unlogged`, `fillfactor` (10 to 100), and `autovacuum` (the `autovacuum_*` parameters in camelCase, checked against PostgreSQL 15 to 19); a change plans as `set (…)` and `reset (…)`, and `set unlogged` or `set logged` is a rewrite of class contract on the `--allow-blocking` gate; a partitioned parent cannot carry any of the three (OKM1932); `okm check` compares `relpersistence` and the modelled `reloptions`, so a hand `SET UNLOGGED` shows as drift (#829).
- `trgm.distance(q)` orders closest first and `trgm.similarity(q)` highest first, both in `orderBy` and in object `select`; `headline(column, matches(q), options?)` is `ts_headline` with the same configuration and tsquery as `matches` (a `tsvector` column is OKM1124); `relevance(q, { rank: "cover" })` is `ts_rank_cd`; an object `select` accepts a filterable hidden column in `where`, a generated `tsvector` included (#832).

#### adapters

- `prepared: named({ max })` from `okmodel/pg/named` runs typed calls whose statement and result types are proven safe on a second Bun.sql client opened with `prepare: true`, and every other call stays on the unnamed client; a changed column set demotes the shape, `42P05` behind a transaction pooler warns once and trips a breaker, and a write of unknown outcome is never run again; `db.statements()` (experimental) reports the mode, the breaker, and why a call stayed unnamed (#803, #811).
- `raw(handle, countOnly(types), "read" | "write", fragment)` names a fragment's statement and returns a frozen `{ length }` from the command tag: a type outside the parameter list, a list whose length is not the fragment's parameter count, or a class beside `countOnly` is OKM1120 before anything is sent (#853).

#### runtime

- `tx({ onLostCommit: LostCommit.resolve })` and `connect(target, { tx: { onLostCommit: LostCommit.resolve } })` settle a transaction whose connection died around `COMMIT`: before `COMMIT` the transaction reads its xid, and after a lost connection one fresh connection to the primary runs `pg_xact_status`, so a committed transaction resolves with the callback's result, an aborted one throws the original failure, and an unresolved one stays OKM1401; a check that cannot reach the server is OKM1403, an adapter that can lose a connection and cannot resolve is OKM1131 at `connect`, and observers get `resolved`; PGlite accepts the option and does nothing, and Neon is refused (#828, #846).
- `tx.advisoryLock(key, { wait })` takes `Wait.skip`, which uses `pg_try_advisory_xact_lock` and returns `Promise<boolean>`, or `Wait.nowait`, which fails at once with `lock_timeout`; without `wait` nothing changes (#864).
- `watch(name, handler)` and `watch(name, options, handler)` subscribe by name, the name being the per-table cursor, and a handler (a function, or an object with `insert`, `update`, `upsert`, `delete`, `truncate`) gets each row as it is now; a function handler also gets `read()`, which returns `{ rows, gone, truncated }` in chunks of 200 keys, inside the transaction when `transaction: true`; `From.now` (the default), `From.start`, and `From.snapshot` from `okmodel/pg/watch` say where a new consumer starts (#841).
- `validators(app)` from `okmodel/validate` builds `insert`, `update`, `row`, and `filters(spec)` for every table, with or without a rule, and `Infer<typeof api.notes.insert>` types them; `v.derived()` turns on the checks the column types imply, `v.standard(schema)` wraps a Zod, Valibot, or ArkType schema, `{ validate: false }` skips one call, and a bad body rejects with OKM1200 before the connection is awaited (#810).
- `insert(rows, { onConflict: { on, update: { hits: inc(1) } } })` takes a `set` object (`inc`, `json.set`, `arr.append`, `arr.remove`, plain values) and runs one statement, so twenty parallel increments of a key give 20; `delete` takes `limit` (OKM1121 for a bad bound) and keeps the tenant predicate inside the limited selection; `insert(rows, { returning: false })` returns `{ count }` and `onConflict: "ignore"` counts the rows inserted; a `Date` in `fragment` binds as an ISO-8601 UTC parameter (#831).
- `aggregate` counts a distinct field inside `select` with `{ count: "field", distinct: true }`, which is `count(distinct column)` and which `having` and `orderBy` name (#856).
- `db.close()` stops the listeners opened on the client and waits for a running handler; a later `watch`, `listen`, or `until` is OKM1805 (#818, #835).

#### tooling

- `okm migrate status --json` and `okm check --json` add `applyRefusals`, one `{ target, code, message }` for each target where apply is refused, and `status()` adds `applyRefusal`; the field is absent when apply is not refused (#875, #885).
- `okm pull` writes an expression partition key as `okmodel/expr` code when its text is a form the helpers build, writes a sub-partitioned table as the nested map, and writes a managed partition rule only when expanding it gives exactly the live children; anything it cannot write stays a plain table or `external` and is named under `not imported` (#833, #840).
- `okm check` prints OKM2132, an information-only hint, when a tenant table has no index that starts with the tenant key; it follows the table's declared scope, so a `global()` table with a column named like the tenant key is not hinted (#821, #827).
- `okm driver test --json` carries the report in `data` (`{ text, failed }`) when a case fails and the exit code stays non-zero (#817).

#### docs

- Handbook: 85 pages that describe an API that differs from 0.11.2 start with one "Changed in 0.12" sentence, the handbook teaches the 0.12 spellings, and the page `queries/guard-calls` and the "A lost COMMIT" section of the transactions page are new (#802, #828, #859, #863).
- The README is a short pitch with two support tables and the roadmap, and it says PostgreSQL is supported today and MySQL, MariaDB, and SQLite are planned in that order (#862).

### ♻️ Changed

#### runtime

- Runtime entries no longer load the DDL renderer and the catalog documents: `quoteIdent` moved into a leaf module, so `okmodel/pg` is 46 files and 276.6 KiB where it was 48 files and 426.1 KiB, and the featureless app loads 70 files where it loaded 72 (#806).
- A postgres.js statement whose parameters are all strings or null is one round trip where it was two (a get dropped from 164.5 to 117.2 microseconds through the client); a statement that carries any other value is sent as before; the wire messages and round trips of every typed call are counted and tested (#830).
- A typed read holds less memory on postgres.js, node-postgres, and Bun.sql (5 to 10 percent: one shared `TextDecoder`, and each driver row is dropped once converted); a full typed read of 200,000 rows of about 1 KB peaks at 1.3 to 2.6 times the driver's own read, and `.all(reason).stream(...)` stays the way to read a large result (#864, #866).
- `testing()` keeps one prepared PGlite template for a catalog that repeats (the second call takes a dump, later calls start from it and skip `initdb` and the catalog, at most three dumps are kept) and keeps the named-statement marker of a pool opened with `named()` (#804, #827).
- The listen opener loads on the first `listen()` and no longer at import, so connecting and running a query starts no listen import (#886).
- `error.code` is `OKM1xxx` when the spec numbers that kind and the kind word (`cancelled`, `timeout`) when it does not; no code is renumbered (#872).
- Error text says what happened and what to do: OKM1210 names the column for a JS number on `t.numeric()` and for a `timestamptz` without an offset; `count()`, aggregate counts, and `raw()` on a number-mode `bigint` refuse a value past 2^53 and say to read it as a string; `lock_timeout` raised by `NOWAIT` says "The lock was busy."; OKM1121 on a `Date` says what to write; OKM1532, OKM1538, OKM1802, OKM1822, and the polling `listen` warning say why or what to do; `toHttp().status` is a union of the default codes plus the override passed in, so a project that sets `connect({ errors: { http } })` compares it against `number` (#821, #839).

#### tooling

- The plan prints the lock label of `create-enum` as `AccessShareLock on the new type, no table lock` and of `add-enum-value` as `ExclusiveLock on the type, no table lock`, and the plan goldens say so (#812).
- `--allow-blocking`, `--allow-protected`, and `--allow-pooler` report `requiresHumanReason: false` because they are flags (#821, #855).
- `okm migrate verify` prints each code once, `okm check` prints one plain `allow` line, and the backfill line says `rows so far` with the real tail key (#821).
- `okm migrate verify` with two migration files that share a number prints the OKM1548 finding before the error about its own target when that target is missing (OKM1845), refuses the connection, or accepts it and never answers (`unavailable`, after about 8 seconds), where it printed only the target error; the finding says which file to keep is not confirmed and advises deleting neither, the exit code stays the target error's, and `--json` keeps the error and carries the finding as an OKM1548 warning (#822).
- `okm generate` of a required column on an empty or unreachable target plans the safe form (add nullable, check, validate, set not null) with a note, and `--fill` labels its last step `kind: set-not-null` of class contract (#812).

### 🐛 Fixed

#### dialects

- `okm generate` and `okm pull` write an `E'…'` literal for a value with a backslash, so the text survives `standard_conforming_strings = off` (#826, #834).
- A series `when` expression written by `okm pull` has `${` and backslashes escaped, so the stored SQL stays text in the generated file (#868).
- An empty `sql` fragment is OKM1060 at definition time for `.default()`, `.generated()`, `index(sql)` and `.where(sql)`, an exclusion `where`, a policy `using` and `check`, `trigger({ when })`, a whitespace-only function body, and an empty partition-key sql, where `okm generate` wrote `(  )`-style SQL (#861, #865).
- Identity and series grants follow the namespace the table is placed in, so `usage`, `select`, and `update` are present on the sequences in `billing` and not only the baseline ones (#872).
- `pgTrgm().gin`, `pgTrgm().gist`, `hstore().gin`, `hstore().gist`, and `ltree().gist` name the form to write instead of a plain `TypeError` (#865).
- A catalog that stored `using gin ("n" int4_ops)` with one baked-in operator class for every column is recreated on upgrade, and a catalog that stored `using gin ("title" gin_trgm_ops)` plans as the same index (#857).

#### adapters

- An aborted or timed-out call on node-postgres and on postgres.js closes its connection, because PostgreSQL delivers a cancel to the backend and not to a statement, so a stray cancel no longer fails the next unrelated query with `57014`; the aborted call costs one reconnect and rejects with the same error as before (#877).
- Bun.sql "Connection closed before the connection was established" is `unavailable` and retryable on all three drivers, and a close after startup stays OKM1402 (#864).
- A waiting node-postgres or Bun.sql pool carries `describe`, so `describe` with a URL that has a query string or an `ssl` object no longer fails with `TypeError: opened.describe is not a function` (#870).

#### runtime

- A `tx()` that is aborted or reaches its deadline while it waits for a connection rejects then with `cancelled` or `timeout`, the callback does not run, and a connection that arrives later is released without `BEGIN`; before, with `max: 1` a second `tx()` aborted at 80 ms still ran about 2 seconds later and committed its insert (#872).
- A transaction stopped with a statement still running closes its connection instead of rolling back and releasing it, so the statement can no longer reach the wire as autocommit after the `ROLLBACK` and commit a row of a transaction that rejected as `cancelled`; a stopped transaction costs one reconnect on postgres.js, node-postgres, and Bun.sql, wrapped connections included (topology, tenancy scope pools, the test recorders), and PGlite and Neon roll back as before (#882, #886).
- A listen chunk that fails to load is reported by the listen that waits for it and is no unhandled rejection when `okmodel/pg/postgresjs` or `okmodel/pg/bun` is imported (#869).
- Change-feed keys are written faithfully: a `timestamptz` key is written in UTC and `bigint` and `numeric` keys keep their digits above 2^53 (#835).
- OKM1936 refuses `transaction: true` when the listen self-test received nothing, which means a pooler, and the PGlite listen adapter quotes the channel name so `cache:users` no longer polls with a warning (#818, #835).
- Observed SQL text keeps no digits of a hex, octal, binary, underscore, or exponent number form, and a literal does not stay in the text: `sanitizeSql` reads quotes, `E'…'` escapes, identifiers, and dollar quotes with the rules of the migration lexer (#886, #888).
- `explain()` accepts the number and bigint parameters `find` accepts on a string `bigint()` column (OKM1602 before), and a failed check written with column handles fills `columns` and `fields()` (#824).
- `okm migrate verify` without `CREATE` on the database is a coded `forbidden` refusal that names the grant (#865).

#### tooling

- A class header is a claim that apply checks: a `-- class:` value other than `expand`, `contract`, or `unclassified` is OKM1953 on every target, and apply, status, and the `okm_history` row use the stronger of the step's `-- class:` line and the class of its SQL, an explicit `-- kind: raw-sql` included, so a column drop labelled `expand` on a protected target is OKM1850 and `okm migrate verify` still reports the file as expand with OKM1548 (#873).
- An `ALTER TABLE` is classified one action at a time, so `add column x integer, drop column note`, `drop note` (the word `COLUMN` is optional), and a column drop that is not the first statement of a step are contract, and OKM1512 uses the same reader; `delete` and `truncate` in a step labelled `expand`, and a statement that no kind matches and that starts with `drop`, are unclassified, so a protected target refuses `drop schema s cascade` (#875, #878).
- The table name of an `ALTER TABLE` is read as PostgreSQL reads it (`"public" . "t"`, `"t"drop column x`, `U&"t"` with `uescape`, a newline or a comment between the parts, `only`, a trailing `*`), and an `ALTER TABLE` whose head cannot be read, or that ends inside an open quote or dollar quote, is unclassified and refused (#880).
- Comments, strings, and identifiers are read by one lexer in `sql-scan.ts`: a `--`, a `/*`, or a `$tag$` inside a quoted identifier or a string is text, `E'…'` takes backslash escapes, block comments nest, and a `$` after a word character (digits and `_` included) belongs to that word; `okm migrate status` shows the `note: apply is refused here` line for the eight spellings of `drop column` QA found; the lint, plpgsql bodies, partition bounds, and the name readers use the same lexer (#884, #887).
- Dollar-quote tags and literals are read case-sensitively, so `$Q$ $q$ $Q$` is one string and a following `DROP COLUMN` is no longer missed, the reverse string is no longer refused as a drop, and OKM1542 no longer reads the word `delete` inside a literal as a keyword; before, a drop after such a string applied on a protected target under a `-- class: expand` label on 0.11.2 too (#889).
- A statement that starts with `with` or `merge` and has a top-level `delete` is unclassified and refused on a protected target; a `with … select` is unchanged (#887).
- Apply and status refuse a missing applied file that sorts before the last file in the checkout (OKM1954) and a pending file that sorts before the last applied one (OKM1955); a missing file that sorts after every remaining file stays ahead by expand or ahead by contract, and two files with one number stay OKM1548 (#873).
- `okm migrate status` and `okm check` are read-only on a protected target again: they print `note: apply is refused here:` and the OKM1850 message after their 0.11.2 output, exit with their 0.11.2 code, and only apply and push refuse (#875).
- `okm check` no longer reports the schema `USAGE` and `CREATE` grants that `okm roles apply` writes and will not remove as drift on a non-superuser owner (#885).
- A concurrent index that fails under a lock wait is probed and dropped between attempts so the retry builds it again, and a lock timeout in the `drop index concurrently` that repairs an INVALID index is another blocked cycle spent from `--lock-wait`: when the wait is spent apply throws OKM1952 with the holders, the true attempt count and the elapsed time, and the text names the index that the next `okm migrate apply` drops and rebuilds, where it said "Nothing was changed." (#812, #825, #865, #866).
- Apply, push, baseline, resolve, seed, roles apply, and partitions maintain share one advisory lock per database under the key `okm` and refuse with OKM1522 while it is held, so two target names on one database no longer apply together; a 0.11.2 client and a 0.12 client do not exclude each other during a mixed deploy (#873, #875).
- Release 1 connects to a database that release 2 expanded after release 1 provisioned it (`okm_history` is read in apply order, so OKM1520 is gone), the keeper of two sibling files is the file `okm_history` shows as run, a database provisioned from one sibling refuses with OKM1548 naming both, and a provisioned id with no file is OKM1951 and never replays `0001` (#812).
- A one-label enum `--replace` plans `ALTER TYPE … RENAME VALUE`, and a replace into an existing label keeps the swap and maps the rows with a case cast (#812).
- `NOT VALID` and `VALIDATE` are two journaled steps so the validate commits alone and holds no writer for the scan, a step failure keeps the server `DETAIL`, objects an extension owns do not make a target non-empty, and the OKM1538 fix says okmodel writes no safe form for a rewriting type change (#825).
- `okm generate` loads a schema whose imports have no extension on Node as it does on Bun (#824).

### 🔒 Security

- `REFRESH MATERIALIZED VIEW CONCURRENTLY` on a client under `rlsTenancy` behind a transaction pooler no longer lets the next client read another tenant's rows with `app.unscoped` still on (#823).
- A namespace from config such as `x' || (select current_user) || '` no longer closes the quote in `to_regclass('…')` and runs, and the `setval` of reference inserts, the `nextval` default, the `pg_notify` channel, and the other inline quoters go through `quoteLiteral` (#834).

## v0.11.2 — 2026-12-04

This release raises three floors: Bun 1.4.4 (`engines.bun`, and `okmodel/pg/bun` refuses an older Bun with OKM1947), postgres.js 4.2.0 (peer `^4.2.0`), and `@neondatabase/serverless` 1.2.1 (peer `^1.2.1`). It also validates request bodies from the schema value with JSON Schema, adds `okm push --dry-run`, and lets `okm roles apply` give the migration role access to its schema. Known limits: on Node 22 and 24, which have no `Temporal`, a `timestamptz` partition key stops every command that reads the schema with OKM1932 until a polyfill is assigned; behind a transaction pooler only the layouts on the several-catalogs page are proven; the Neon service was exercised by one manual `okm driver test neon` run, not by CI.

### 💥 Breaking Changes

- Bun below 1.4.4 is refused: `okmodel/pg/bun` throws OKM1947 when a pool opens, `okm driver test` stops below 1.4.4 where it stopped below 1.4.0, and `engines.bun` is `>=1.4.4`, so run `bun upgrade` or use `okmodel/pg/postgresjs` or `okmodel/pg/pg` on the older Bun (#797).
- postgres.js 3 is no longer supported: the `postgres` peer is `^4.2.0` where it was `^3.4.9 || ^4.0.0`, and the adapter no longer carries its 3.x workarounds, so move to postgres.js 4.2.0 or later (#797).
- The `@neondatabase/serverless` peer is `^1.2.1` where it was `^1.2.0`, so an install on 1.2.0 must move to 1.2.1 or later (#797).
- `insert["~standard"].validate` on a table handle returns issues where it threw: an unknown key is `unknown_key` (OKM1120 before), a guarded key is `guarded` (OKM1190 before), a body that is not an object is `type` (OKM1121 before), and a list of rows is a `type` issue where it used to be validated; `insert.validate` and `insert.check` are unchanged (#792).
- `insert.pick` and `insert.omit` on a table handle throw OKM1120 for a name that is not a column, where an unknown name was ignored and checked nothing; TypeScript already rejected such a name (#792).

### ✨ Added

- `app.input.<table>.insert` and `app.input.<table>.update` validate a request body from the schema value alone, with no client and no connection, once `okmodel/validate` is imported; each is a Standard Schema with `validate`, `check`, `pick`, `omit`, and `strip`, `update` takes the patch and not `{ set }`, and a table with validation off is OKM1202 (#792).
- `app.output.<table>` is the row a read returns, and its JSON Schema leaves out hidden and sensitive columns (#792).
- `jsonSchema.input` and `jsonSchema.output` take `{ target }` of `draft-2020-12`, `draft-07`, or `openapi-3.0`, any other target is OKM1203, and a rule a schema cannot state is listed under `x-okmodel.unchecked` (#792).
- `preloadValidation()` from `okmodel/validate` loads the validation engine at startup, after which `~standard.validate` returns its result without a promise when no rule on the path is async (#792).
- `describe(schema).boundary` lists for each table and column whether it is `hidden`, `guarded`, or `sensitive` and which rules and libraries check it, and it is outside the catalog, so no hash changes (#792).
- `describe()` returns `catalogHash` and `startupHash`; `startupHash` is the value `okm_meta` stores, so a service can compare the running schema with its database at startup (#796).
- `app.input.<table>.filters(spec)` returns a Standard Schema and JSON Schema for the request of a list endpoint: the allowed fields and relations, `sort` (the key `parse` reads, not `orderBy`), `limit`, and `after` (#796).
- `okm push --json` adds `planned`, `applied`, and `nothingApplied` to `data`, and `schemas/cli-1/push.json` lists them as required (#795).
- `okm push --dry-run` plans against the live catalog, runs the refusals that only read the database, and applies nothing, so a plan with steps prints `would apply push-<n>`; it prints `no changes` with `nothingApplied` true even when a real push would re-stamp the catalog hash, so `nothingApplied` does not promise that a real push would write nothing (#795).
- `okm roles apply --transfer-schema-ownership` makes the migration role the owner of the schema when the admin role or `pg_database_owner` owns it, and `okm roles status` shows the schema owner and what the migration and app roles hold on it (#793).

### ♻️ Changed

- `tx()` sends `COMMIT` and the connection release as one message on Bun.sql, node-postgres, and postgres.js, so a transaction of one statement takes three messages where it took five (#794).
- A `tx()` whose connection dies after `COMMIT` ran and before the answer arrived reports `outcome_unknown` (OKM1401), where a failed release after a successful commit did not fail the call; the server keeps the commit, so check before you retry (#794).
- A consumer that validates `okm push --json` against a saved copy of the old `schemas/cli-1/push.json` rejects the new keys because the file sets `additionalProperties: false`; take the new file from `okm schema push` (#795).
- The result of `~standard.validate` on a validator or a table handle is typed `StandardResult | Promise<StandardResult>`, so a caller that chained `.then` on it must `await` it (#792).

### 🐛 Fixed

- `okm roles apply` gives the migration role `CREATE` and `USAGE` on the schema `namespace` names and the app role `USAGE`, then reads each grant back (OKM1825 when one is missing), so the migration login can create objects in `public` on PostgreSQL 15 and later instead of stopping with `permission denied for schema public` (#793).
- `okm migrate apply`, `okm push`, and `okm migrate baseline` no longer need `CREATE` on the database to find a `namespace` schema that already exists, so a migration role with `CREATE` on that schema only runs them (#793).

## v0.11.1 — 2026-12-03

This patch release makes `rlsTenancy` work with a `text` key and with `tx()` under a session role, aligns `testing()` and `okm import drizzle` with what `okm migrate apply` and drizzle-kit produce, and adds pgvector on PGlite and push wakes for `watch` on Bun.sql; one fix can fail a schema that built on 0.11.0.

### 💥 Breaking Changes

- A `foreignKeys` entry whose `references.table` is not a table key now throws OKM1020, including a SQL name used under `casing`, so a schema that built on 0.11.0 can fail; before, `schema()` dropped the foreign key without a message, and the error names the table to use (#788).

### ✨ Added

- PGlite loads pgvector when the schema declares `vector` and `@electric-sql/pglite-pgvector` is installed, through `testing()` only; `open()` and `connect()` alone load no extension bundle, the package is a new optional peer, and OKM1946 is the error when it is missing (#786).
- `watch` on `okmodel/pg/bun` wakes by push instead of polling at `every`: it listens on a dedicated client opened from the direct URL, falls back to polling with the same delivery self-test, and treats `push: "required"` and `listenUrl` as postgres.js does; the listen client reads `sslmode` from the URL and not the `ssl` option of `open` (#790).

### 🐛 Fixed

- `rlsTenancy` with a `text` key passes the policy check on the first scoped statement instead of failing with OKM1708; the catalog hash of an `rlsTenancy` schema with a `text` key changes, so a project that applied one on 0.11.0 sees OKM1549 from `okm migrate check` until its last migration is replaced (#789).
- `tx()` works with a session role and `rlsTenancy`: the role check no longer runs inside the caller's transaction, and it runs once per client (#789).
- `testing()` leaves row security in the same state as `okm migrate apply`, including `rls: true` with no policy (#788).
- `okm import drizzle` keeps the export name of a directly exported table with Drizzle 1.0-rc `defineRelations`, keeps foreign key names on drizzle-orm 0.45 and 1.0-rc so `okm migrate baseline` finds a database drizzle-kit made, and reads check expressions on 1.0-rc; unique, primary key, and check names that differ from okmodel's generated names are still not carried, so baseline stops with OKM1858 and a rename per constraint (#787).
- `okm pull --casing snake` writes a named foreign key against the emitted table key, so baseline no longer plans `drop constraint` for it (#787).

## v0.11.0 — 2026-12-02

The catalog hash changes for a schema that worked on 0.10.6 in three cases: a tenant table no longer carries a second unique constraint next to its tenant primary key, a nullable column with `.default(null)` no longer stores a default, and a table or column `comment` is now stored. `okm generate` plans a `drop index` for the first and a comment step for the third, and the second needs no migration step. Generated migration SQL also differs from 0.10.6 in three ways: a column type change that rewrites the table carries a `-- weight: rewrite` comment, a renamed view column is `alter view ... rename column`, and the `revoke execute on function ... from public` step moves (see Breaking Changes). Known limits: on Node 22 and 24, which have no `Temporal`, a `timestamptz` partition key stops every command that reads the schema with OKM1932 until a polyfill is assigned; behind a transaction pooler only the two layouts on the several-catalogs page are proven; the Neon service was exercised by one manual `okm driver test neon` run, not by CI.

### 💥 Breaking Changes

#### dialects

- Tenant tables no longer get a second unique constraint next to the tenant primary key, so their catalog hash changes and `okm generate` writes the `drop index` for an existing database.
- A nullable column with `.default(null)` stores no default, so the catalog hash of a schema that calls it changes and no migration step follows.
- A table or column `comment` that 0.10.6 checked and did not store is now stored and written as `COMMENT ON`, so the catalog hash of a schema that sets one changes and `okm generate` plans a comment step.
- `.generated()` takes a callback `(columns) => expression` and no longer a SQL string; a string is a type error and throws `build is not a function` when the catalog is first read.
- `ViewBuilt`, `ViewColumnInput`, `ViewFrom`, and `MaterializedViewIndexInput` are no longer exported from `okmodel/view`.
- A column type change that rewrites the table now carries a `-- weight: rewrite` comment in the generated migration, and `okm migrate apply` applies the blocking-step rule described under Added to it.
- Renaming a view column is now `alter view ... rename column` where 0.10.6 dropped the view and created it again.
- A `security definer` function is now followed by `revoke execute on function ... from public`, and a plan for a managed role no longer writes that revoke for a `security invoker` function (the plan's `alter default privileges ... revoke execute on functions from public` stays).
- A boolean column takes only `true` and `false`; any other value is OKM1210, where 0.10.6 wrote any truthy value as `true`.
- A range object without `lowerInclusive` and `upperInclusive` is `[)`; in 0.10.6 a missing flag wrote `(` and `)`, and the write and filter types now make both flags optional.
- A custom `ColumnTenancy` no longer receives `encode` in `predicate` or `lockPredicate`; a tenant key of type `int` or `bigint` is encoded once from the tenancy's own wire value.

#### adapters

- The `@electric-sql/pglite` peer moves from `^0.5.8` to `^0.6.1`, which embeds PostgreSQL 19.0.
- `prepared: "named"` on `okmodel/pg/bun` is refused with OKM1120, because Bun.sql returns binary cells for some types with it and no decode is safe.

#### runtime

- `inList` and `notIn` on a plain column of a built-in scalar type or `citext` send one array parameter (`= any($n::type[])`, `<> all(...)`), so the statement text changes and a list of any length is one statement; enums, domains, composites, ranges, and array columns keep one parameter per value.
- `delete({ returning: true })` returns every deleted row instead of failing with OKM1120, and the `delete` signature has overloads.
- A client for a catalog in a non-public namespace opens every connection with that schema first on `search_path`; a pool you pass to `connect()` without the path is refused with OKM1804, and a Neon HTTP client for such a catalog is refused.
- `sum`, `avg`, `runningTotal`, and computed totals over an integer column that reads as a number are OKM1210 outside plus or minus 2^53 - 1, where 0.10.6 returned a rounded number.
- `inc` on a `t.bigint({ as: "number" })` column is OKM1210 and leaves the row unchanged when the total would leave the safe integer range.

#### tooling

- A `roles` entry is an object `{ name, env? }` and a name string is refused with OKM1910; the `managed` and `columns` fields are gone, so another role is another key of `roles` and column privileges move to the `grants` option.
- The ledger tables (`okm_meta`, `okm_history`, `okm_backfill`) are read only from the configured namespace, `public` when the config sets none; a ledger that lived only in a `search_path` schema is no longer found.
- Ctrl+D at an `okm generate` or `okm init` question ends as a cancelled error with the message `Cancelled at the prompt.`, where 0.10.6 reported a driver error; the message no longer says "Nothing was written." and no longer shows the `--allow` hint.

### ✨ Added

#### dialects

- `table({ partition })` declares a range, list, or hash partition, the planner attaches children to a live parent without an exclusive lock, `okm partitions <table>` and `okm partitions maintain <table>` read the bounds and create the window, and a declaration outside what PostgreSQL can change in place is refused with OKM1932, `okm check` fails when pg_partman also lists the table (OKM2210), and it warns when a query does not constrain the partition key (OKM2130).
- The `exclusions` table option adds exclusion constraints, which `okm generate` adds to an existing table in one blocking statement behind an overlap check that fails with OKM1922, and `withoutOverlaps: true` on a primary key and `period: true` on a foreign key add temporal keys on PostgreSQL 18.
- `t.composite(name, fields)` declares a composite type that is written as `jsonb`, and a field change that an array, a nested composite, or a function depends on is refused with OKM1915.
- `t.range(name, { subtype })` declares a custom range type, and `t.tstzmultirange()`, `t.datemultirange()`, `t.int4multirange()`, `t.int8multirange()`, and `t.nummultirange()` declare multirange columns.
- Range columns take the filters `adjacent`, `before`, `after`, and `isEmpty`, and `okm check` warns when an exclusion builds a range from a start and an end with no check that orders them (OKM2128).
- `.generated(build, { stored: false })` creates a `VIRTUAL` generated column where 0.10.6 wrote `STORED` for it, and a refused virtual column is OKM1920, a change between stored and virtual is OKM1927, a virtual column that becomes a plain one needs a fill (OKM1928), and rows that would violate a check or `NOT NULL` stop with OKM1922.
- `trigger({ event })` declares a database-wide event trigger that is refused when its shape is wrong (OKM1931), `okmodel/event` carries the `guardDdl`, `enableRls`, `auditDdl`, and `notifyDdl` presets, `okm check` warns about a command tag its event never sees (OKM2129), and creating one without the privilege is OKM2209.
- `referencing` on a statement-level `after` trigger names its transition tables.
- `fn(name, { kind: "procedure" })` declares a procedure with `OUT` arguments, `commits: true` for a body that commits, and `procedure.run(db, args)` to read the `OUT` values from a `CALL`, and `okm check` warns about a definer procedure on a tenant table (OKM2125), a commit inside an exception handler (OKM2126), and an undeclared or standard SQLSTATE (OKM2127).
- The `policies` table option declares permissive and restrictive row-level security policies, a malformed declaration is OKM1924, a policy cycle is OKM1925, and `okm check` warns about a missing leading index, a call outside an InitPlan, a definer function over a forced table, a role that bypasses row security, a role missing from the config, policies while row security is off, an `UPDATE` policy with no `SELECT` policy, and a restrictive `SELECT` that filters `RETURNING` (OKM2110 to OKM2117).
- A `grants` option on a table, view, function, sequence, type, or schema grants privileges to role keys from the config, a column list such as `{ select: ["id", "title"] }` grants those columns only, a `REVOKE` that another grantor's grant keeps in place is OKM1913, and a role the server lacks is OKM1940.
- A `comment` on an index, view, materialized view, function, procedure, trigger, event trigger, sequence, enum, domain, composite type, range type, constraint, or policy is written as `COMMENT ON`, and `okm check` lists a comment the schema does not declare (OKM2107).
- An index takes `.where()`, `.include()`, `.desc()`, `.nullsFirst()`, `.nullsLast()`, `.ops()`, `.using()`, `.with()`, and `.concurrently()`, an option the access method lacks is OKM1903, `okm check` warns about a duplicate index (OKM2104), a redundant prefix index (OKM2105), and a partial index whose column is also a bound filter (OKM2106), and a development warning names a computed aggregate with no index on its foreign key (OKM2012).
- `index(sql\`...\`)` builds an expression index.
- A composite foreign key is `foreignKeys` on the table, a reference takes `match: "full"`, `onDelete: { setNull: [columns] }` nulls only the columns it names, a target that is not a primary key or unique is OKM1921, and `okm check` warns about a nullable composite key under `MATCH SIMPLE` (OKM2108).
- A check written as `{ expression, enforced: false }` stores `NOT ENFORCED`.
- `view(name, { tables }, body)` declares a view from a `find` or `aggregate` call so its columns take their types from that call, a view takes `checkOption` (`"local"` or `"cascaded"`) and `barrier`, two views that list each other are OKM1900, a `NOT NULL` view column that reads `NULL` is OKM1901, and an invoker view over a table the role cannot select is OKM1902.
- `rlsTenancy`, `columnTenancy`, and `compositeTenancy` take a tenant key `type` of `"text"`, `"int"`, or `"bigint"` as well as `"uuid"`, and `for()` takes the matching value.
- `okmodel/seq` adds `sequence()` counters with `scope`, `reset`, and `when`, `numbered()` prints a counter as a reference such as `INV-000042`, bounds that do not fit are OKM2121, a counter whose scope or type changes in place is OKM2122, a sequence type change PostgreSQL cannot make is OKM2124, and `okm check` warns about a deleted counter row, a reference that omits its period, a changed start, and a year taken from a `timestamptz` (OKM2118 to OKM2120, OKM2123).
- `okmodel/expr` adds typed SQL expressions as plain data; each helper carries its result type, whether it can be null, and its volatility.
- `okmodel/pg/pgvector` adds `vector` and `halfvec` columns, `hnsw` and `ivfflat` indexes, and the `nearest`, `within`, and `distance` query forms, a declaration pgvector refuses is OKM1930, and an `hnsw` build that runs out of shared memory is OKM2208.
- `okmodel/pg/catalog` exports `armCatalog()`, which installs the catalog compiler in a single-file bundle, and `okmodel/pg` has a `workerd` export condition.
- `okmodel/policy` and `okmodel/session/role` are new entries, `sessionSettings(settings, { role })` names the SQL role a unit of work runs as, `bindSessionRoles()` binds the roles map and a `roles` map given before it is OKM1929, a login role that is not a member of the session role is OKM1923, and `settingList` writes a `text[]` setting.

#### adapters

- PostgreSQL 15 to 19 are the tested majors, where the 0.10.6 package description said 15 to 18, and PGlite 0.6.1 embeds PostgreSQL 19.0.

#### runtime

- `watch` on a table runs a handler at start, after each `NOTIFY` wake, after a reconnect, and at least every `every`, `until` resolves with the first matching row, `tx.notify` sends a wake, a `push: required` watch on a URL that cannot deliver notifications is OKM1934, and `okm doctor` and a running watch report a notification queue that is half full (OKM2212).
- `watch: { feed: { keep } }` stores changed keys in `okm_changes` with one cursor per consumer; a cursor behind retention calls `onResync` or throws OKM1935, and a handler transaction on a pooled URL is OKM1936.

#### tooling

- `okm migrate status`, `plan`, and `apply --fleet` run one reviewed plan across many databases from the `fleet` config key, `apply` takes `--plan`, `--group`, `--only`, `--parallel`, `--max-failures`, and `--report`, `status --fleet --drift` compares each database with the catalog its history names, `ensureHead` brings a new tenant database to the head, an apply is refused when a database moved after the plan (OKM1933), and a contract step is refused while a database lacks the expand migration (OKM2211).
- A step marked `-- weight: blocking` or `-- weight: rewrite` on a table of over 100,000 estimated rows is OKM1847 and stops `okm migrate apply` and `okm push` before the first step until `--allow-blocking`.
- `okm migrate apply --lock-wait <duration>` retries a blocked step in a new transaction until the time is spent, 2 minutes by default and `0` to try once, and says who holds the lock when it gives up.
- `okm generate --rename <table>.<old>=<new>` and `--drop-and-add` answer the rename question without a terminal, and `okm migrate plan` takes the same flags.
- `okm generate --fill <table>.<column>=<sql expression>` fills a column made required, or a new required column with no default, on a table that has rows; the expression is checked on the target, a fill that hits the 2 s statement timeout is OKM1937, and a probe that would count zero rows because the table forces row-level security is refused with OKM1926.
- `okm generate --allow CODE="reason"` writes the `-- okm-allow` line for that code without a terminal, repeated for each code, and a terminal asks for every code a step can carry; a step with no acknowledgement writes nothing.
- `okm check` runs a partial-index predicate, an expression index, and a generated expression in a scratch database and refuses one that Postgres rejects, such as a non-immutable predicate, as OKM1848; without `@electric-sql/pglite` and a scratch database it prints OKM2213 and the expression is not verified.
- `okm roles apply --admin-env <NAME>` creates the roles the config names and aligns `connectionLimit` and `validUntil`, `okm roles status` reads role attributes and one login each, `okm roles generate` prints random role URLs once or writes them to a git-ignored file, `okm roles set-password <role>` sets one password (a weak one is OKM1912), a role that does not exist is OKM1911, and a managed role with a forbidden attribute is OKM1914.
- A `roles` entry takes `env`, `connectionLimit`, `validUntil`, `memberOf`, and `bypassRls` as well as `name`.
- `okm access <table|role>` reads grants, grantors, and memberships for a table or a role.
- `okm call <routine> --arg name=value` runs a procedure and prints JSON, and `--rollback` runs it in a transaction that is rolled back.
- `okm` prints pretty output on a terminal and plain output when `NO_COLOR` or `CI` is set or `TERM` is `dumb`, `FORCE_COLOR` forces pretty and `FORCE_COLOR=0` forces plain, and prose wraps on a terminal only.
- `okm help <code>` prints the page for one error code.
- `okm doctor` reports a sequence whose last value is behind the highest stored id, a sequence that has used half its range, and a counter behind its rows (OKM2205 to OKM2207).
- `listenUrl` in the config names the direct URL for `okm doctor`'s push self-test when `database` is a pooled URL.

#### docs

- A marked schema example in the handbook runs in the browser: it plans with `planMigration`, applies the steps to in-memory PGlite, and shows that the second plan is empty.
- Each error code has its own markdown page at `/docs/reference/errors/OKM####.md`, and a browser request for an error-code URL redirects to its anchor on the Errors page.

### ♻️ Changed

#### dialects

- `schema()` compiles foreign keys, indexes, checks, exclusions, policies, series, and composites on the first `.catalog` read, so an app without those features no longer parses their compilers.

#### runtime

- Keyset `page()` and `stream()` carry an index bound, so a late page of a large table reads far fewer index buffers.
- `infinity` and `-infinity` read and write as those strings in `iso` mode on `timestamptz`, `timestamp`, `date`, and `interval`, and raise OKM1210 naming the column and the mode in `date` and `temporal` mode.
- A codec that refuses a value names what it got, such as `the string "true"`, and a class 22 rejection from PostgreSQL names the table, the reason, and the fields that can hold such a value.
- A call after `close()` on postgres.js and node-postgres says "The client is closed" and keeps kind `unavailable`.

#### tooling

- A type change PostgreSQL makes without a rewrite (varchar widening, varchar to text, numeric precision at one scale, timestamp and time precision, `interval(n)` precision increase, `varbit(n)` limit increase) is a plain `ALTER COLUMN TYPE` and needs no allow.
- `--lock-timeout` and `--statement-timeout` take a duration such as `30s` or `2m` as well as a bare number of milliseconds, and `okm migrate plan` no longer requires a name.
- `okm check` and `okm doctor` print `database comparison skipped` when the target has no `okm_meta`, so a read that compared nothing no longer looks like a pass.
- `okm doctor --production` JSON gains the severity `skip` and `summary.skip`, additive inside `okm.cli/1`; a consumer that switches on severity must treat one it does not know as a warning.
- The `$id` of every CLI JSON Schema is now `https://okm.omqkhafi.dev/schemas/cli-1/<name>.json`, which the handbook site serves, where 0.10.6 used `https://okmodel.dev/schemas/cli-1/`.
- `okm pull` reads the configured namespace by default, and its report counts roles, grants, and default privileges instead of printing zero.
- In the CLI, a non-PostgreSQL URL is OKM1944 and a wrong password is OKM1945.
- A `.okm` catalog whose migration is not applied says so and names `okm build`.

#### docs

- Handbook headings changed on 55 existing pages, so a deep link to an old section anchor may need updating, and `/llms.txt` lists every public handbook page with an Optional section naming `llms-core` and one file per section, where 0.10.6 also served `llms-full.txt`.

### 🐛 Fixed

#### adapters

- A namespace client behind a transaction pooler keeps its `search_path` after `tx()`, `batch()`, `db.with()`, `reserve()`, or a stream releases a reserved connection; before, every statement after the first release landed in `public`.
- Disposing a `with` or `for` client, or a transaction client, no longer closes the parent pool.
- `okmodel/pg/pglite` builds in a webpack web build; it failed on `import("node:async_hooks")`.
- The `options` startup parameter of node-postgres and Neon WebSocket escapes white space and backslashes, so `searchPath: "alpha, public"` works there.

#### runtime

- A second `path()`, `isEmpty()`, `within()`, or `nearest()` on one query shape no longer reuses the first statement.
- `okid` returns the requested length from every alphabet; an alphabet whose size is not a power of two could return a short id or pad it with the first character.
- An `insert` list with an `onConflict` update that repeats its key is OKM1120 naming the key and the two rows before any SQL is sent, and `manyThrough()` with positional arguments is OKM1020 instead of a `TypeError`.
- A scoped write in a root batch is OKM2131 before anything is sent.

#### tooling

- `okm push` inserts the declared reference rows instead of leaving the table empty.
- `okm pull` keeps the tenant key where a primary key or unique lists it, so the project it writes needs no migration.
- `okm doctor --production` reports a probe the role may not run as skipped, where a role with `select` on a view only exited with code 5.
- A `primaryKey` list that holds an identity column is the key; it was refused as two keys, and `okm pull` skipped the column and the key.
- A `VALIDATE` on a table created earlier in the same migration is no longer a lint finding.
- An enum removal or reorder keeps the column default across the type swap.
- A column default is compared as the server prints it, and arrays compare by element type and ignore the rank, so `okm check` reports no drift for them.
- `okm driver test` drops only the tables its cases created and refuses a target with migration history with OKM1943.
- `okm import drizzle` needs no `postgres` package.
- `okm` no longer records or rewrites an agent skill file another tool installed, and `okm agents status` names it as installed by another tool.

## v0.10.6 — 2026-11-13

The catalog hash does not change, and migration SQL does not change. A keyset `page()` or `stream()` on a non-null column, including the primary-key tie-break, compares with `>` or `<` alone so Postgres can start at that key in the index; a nullable column and a left join keep the previous SQL, and cursor values and row order stay the same. Known limit: on postgres.js, Bun.sql, and Neon, `timeouts.acquire` bounds only `tx()` and `reserve()`, not an ordinary call.

### 🐛 Fixed

- On postgres.js 4, `update` and `delete` report how many rows changed instead of zero after the write committed, and `postgres` 4 is an accepted peer.
- On postgres.js and node-postgres, `timeout` and `timeouts.statement` bound a call, and `timeouts.acquire` bounds the wait for a connection as OKM1846 (kind `timeout`) before the statement is sent.
- A refused, reset, or dropped connection is kind `unavailable` and retryable on node-postgres, Bun.sql, and Neon, including when the server is down.
- A replica that cannot be reached no longer fails `connect()` or a read: the primary still serves writes, a read falls back to the primary when fallback is `primary`, and a primary that cannot be reached still fails `connect()`.
- Neon `connect({ timeout, signal })` bounds the startup check (kind `timeout` or `cancelled`), a later call can still pass `signal`, and an abort after the statement is sent keeps that statement's result so a committed write is not reported as cancelled.
- Neon HTTP `connect` and `open` refuse `searchPath` with OKM1120 (kind `invalid`) instead of ignoring it.
- After a migration group rolls back, `okm migrate status` names the step `okm migrate apply` will resume, using the same step numbers as apply.

### ♻️ Changed

- `page()` and `stream()` on a large table stay on the primary-key index when the sort key cannot be null.
- Importing any driver loads less code before the first query.
- Internal: the size gates moved to fit postgres.js 4 row counts and the Neon connect entry, and the lifecycle check treats a small share of known skips as sampling noise.

## v0.10.5 — 2026-11-05

Nothing changes in the catalog hash, the generated SQL, or the public API.

### ✨ Added

- `okm generate` on a terminal now asks before it writes a migration that drops a table, column, or other object. It lists each drop and asks `Drop it? [y/N]`. A yes asks for a reason and writes the `-- okm-allow` line for you, so `okm migrate apply` accepts the file; pressing Enter writes `confirmed at okm generate`. A no writes nothing. CI, pipes, and `--json` behave as before.
- Examples: snaplink, a link shortener on Cloudflare Workers, Hono, and Neon.

## v0.10.4 — 2026-11-04

Nothing changes in the catalog hash, the generated SQL, or the public API.

### 🐛 Fixed

- `okm` now runs in a project without the `postgres` package, and a command that needs to connect exits with code 2 and says to run `bun add -d postgres` instead of failing with `ERR_MODULE_NOT_FOUND`.
- On the Neon adapter, a call after `close()` is now refused with OKM1120 (not retryable) even when `close()` ran before the startup check finished, instead of failing as a retryable outage.

### ♻️ Changed

- Docs: the CLI, drivers, and Workers pages say that `okm` connects with postgres.js whichever driver the app uses, and the connect page explains when a Neon query counts as started at `close()`.

## v0.10.3 — 2026-11-03

Nothing changes in the catalog hash or the generated SQL. Date and time modes only change how values are read and written in your code.

### 💥 Breaking Changes

- Date and time columns now read as ISO strings by default (`iso` mode), so their row types become `string`. To keep the old Temporal values, set `schema({ tables, defaults: { time: "temporal" } })`. Temporal mode needs Node 26+ or Bun 1.4+, or a `Temporal` polyfill on Node 22, Node 24, and Cloudflare Workers.

### ✨ Added

- Date and time columns take a mode: `iso`, `date` (JavaScript `Date`), or `temporal`. Set it for the whole schema with `schema({ defaults: { time } })`, or per column with `{ mode }`, for example `t.timestamptz({ mode: "temporal" })`.
- `okm init --time <iso|date|temporal>` writes the chosen mode into a new schema.
- `.defaultNow()` sets a date or timestamp column's default to the database's current time.
- `connect()` fails at once, with a clear message, when a column uses `temporal` mode and the runtime has no `Temporal` global.

### 🐛 Fixed

- In `okmodel/pg/neon` HTTP mode, `date`, `timestamptz`, `json`, and array values, and day `bucket()` keys, read as `null`. HTTP mode now reads every column the same way as WebSocket mode, and a value it cannot decode raises an error instead of becoming `null`.
- On the Neon adapter, `close()` lets queries that already started finish, and a call made after `close()` is now reported as a misuse (OKM1120, not retryable) instead of a database outage.

### ♻️ Changed

- Docs: a new page on date and time columns, and the Workers page now covers Temporal on Workers, closing the client after background work with `waitUntil`, and what was verified against Neon. The `workers-neon` example is refreshed with Hono, current Wrangler, and a date and time column.
- Internal: the docs site no longer reads the repository at request time, and CI skips the post-merge suite for site-only changes.

## v0.10.2 — 2026-11-02

Nothing changes in the catalog hash, the generated SQL, or the public API, apart from the stricter `descendants()` and `ancestors()` types below.

### 🐛 Fixed

- A value that a `.sensitive()` or hidden column rejects no longer appears in the error. Reads now say only `Field <name> was rejected.` (OKM1210) in the message, `toHttp()`, `log()`, and the cause, as writes already did. This covers a `where` on `find`, `page`, `one`, `count`, and `exists`, values inside `inList`, relation filters (`has`, `none`, `every`), and the `where` of `update` and `delete`. An ordinary column still names the rejected value.
- `distinctOn` reports the default-limit warning (OKM2011) even after an earlier `distinct` read. Each read that takes a default limit now reports it from its own call site.
- The OKM1120 "Accepted names" list on a write names only the fields that write may set. Columns it would refuse with OKM1190 are left out: an `id()` identity default, guarded columns (unless `allow` names them), trait fields, and the primary key on an update. A primary key you set yourself stays in the list on an insert.
- `descendants()` and `ancestors()` on a `tree()` table now need an options argument with a `limit` in TypeScript when `connect` does not set `limits.find`, the same as `find()`. A bare `descendants(id)` used to compile and then throw OKM1101. With `limits.find` set, a bare id still works, and `.all(reason)` is still available.
- On a Bun.sql pool from `open()`, a query that the server terminated while it ran (for example with `pg_terminate_backend`) now fails with a lost-connection error. It used to run again on a new connection. Bun 1.4.4 made this happen every time.
- When a seed file fails to import, `okm seed` now names the seed file and the module that could not be loaded.
- On the docs site, unknown pages return 404 instead of a server error, and the old `/docs/define/*` and `/docs/start/*` links redirect to their new pages.

### 📚 Docs

- The error pages no longer claim that row values never appear in errors. They say when a value can appear in `toHttp()` for an ordinary column, and that a table with any `.sensitive()` column keeps `values()` undefined and a reduced cause even with `errors.includeValues`.
- The seed docs explain that relative imports in a seed file use the `.ts` extension under `bunx okm`, with an example that seeds a global `tenants` table and then tenant rows.

## v0.10.1 — 2026-11-01

### 💥 Breaking Changes

- `descendants()` and `ancestors()` on a `tree()` table now need a row bound, the same as `find()`. Pass `limit`, set a default with `connect({ limits: { find } })`, or read every row with `.all(reason)`. Without one the call throws OKM1101 (`descendants() needs a limit.`). A `limit` above `limits.max` is OKM1101 too. `depth` still counts walk steps and is not a row limit.

### ♻️ Changed

- Idle pool connections now close after 30 seconds on postgres.js, node-postgres, Bun.sql, and Neon over WebSocket. Set `idleTimeoutMs` on `connect` or `open` to change it, or `idleTimeoutMs: 0` to keep idle connections open as before. A pool reconnects on the next query, including inside `db.with()` and `tx()`. A short script that ends without `await db.close()` can now wait for the idle timer before it exits; call `db.close()` or set `idleTimeoutMs: 0`. Neon over HTTP refuses the option (OKM1120), and PGlite has no pool to time out.

### ✨ Added

- When `connect({ limits })` sets `limits.find` or `limits.page`, `find()` and `page()` no longer require `limit` in TypeScript, so a bare `find()` compiles and uses that default. Each key works on its own, and `max` does not change the types. A client without `limits`, including `testing()`, still requires `limit`.
- `okm init` writes `limits: { find: 100, include: 20, page: 50, groupBy: 500, max: 1000 }` into a new generated client. When an existing client has no limits, it prints the snippet instead of editing the file. `okm init --limits` adds them to a generated client you have not edited; an edited client is printed and left as it is.

### 🐛 Fixed

- A generated column is now ordered after the columns its expression reads. `testing().close()` and the migration planner no longer fail with Postgres error `2BP01` when the generated column's name sorts before one of its sources. The catalog hash and existing migration files do not change.
- `onQuery` on a `db.with()` client reports one event per call. The settings prelude, `BEGIN`, `COMMIT`, and `RESET ALL` are no longer reported as separate queries.
- `WriteEvent.settings` lists the setting names, never the values, for writes through a `db.with()` client, including `tx()`, typed `raw()`, archive, and restore. It used to be empty.
- Under `for()`, warning OKM2005 no longer fires when `orderBy` ends on the rest of a unique key that starts with the pinned tenant key.
- `distinct` and `distinctOn` reads honor `limits.find` and `limits.max`.
- The OKM1120 list of accepted names on insert, update, upsert, and first-or-create no longer offers the tenant key, which those writes fill in. Reads still list it.
- OKM1709 says "an int" instead of "a int".
- When `process.cwd()` throws, as on some edge runtimes, okmodel uses `./.okm`, the same as when `process.cwd` is missing.

### 🔥 Removed

- Error code OKM1025. It was registered but never thrown: two `Register` declarations that give `schema` different types are already TypeScript error TS2717. The number stays unused.

### 📚 Docs

- The handbook at [okm.omqkhafi.dev](https://okm.omqkhafi.dev) has a new structure: capability groups, a first-success path, Concepts, Frameworks pages with tested examples, task Guides, a split CLI reference, Handling errors, one Observability page, and new homepage examples.
- The Markdown pages in the package's `docs/` folder are now generated from the handbook and the error registry.

## v0.10.0 — 2026-10-28

### 💥 Breaking Changes

- `DriverCapabilities` no longer includes `prepared` or `describe`. Prepared-statement mode stays a connect option. A driver that can describe a statement still exposes `pool.describe`.
- `hidden({ filterable })` accepts only a literal `true`. `false` and a boolean variable are type errors. Call `hidden()` with no argument. Passing `false` from JavaScript still leaves the column hidden and not filterable.
- `okm migrate plan --json` finding `reason` is an untrusted object. `okm migrate baseline --json` unmanaged `name` is an untrusted object. `okm migrate status` JSON `id`, `kind`, and `state` are untrusted objects. A database error's text is `errors[].detail`. `summary` stays a registry sentence, or `A database error was returned (<kind>).` when the code has no page.
- `db.batch` of a versioned update throws OKM1121 before any statement; move that update into `tx()`. `tx.batch` is unchanged, and `version: "any"` stays allowed.
- Bound parameters stay off an error cause unless `includeValues` is set. A page cursor for a hidden or sensitive `orderBy` carries only the primary key (a gone row is OKM1130), and `OkmError` is branded so `instanceof` matches across two copies of the class (#541).

### behaviour changes

- Indexes on a tenant table lead with the tenant key (`indexes: true`, the default). A unique index is unique per tenant, so two tenants may share a value. `tenantIndexes: false` turns the prefix off for one table. `.global("reason")` opts one index out (an empty reason is refused) and `.scoped()` opts one index in. The nearest level wins. An index that already leads with the key is unchanged, and the next `okm generate` writes nothing. An index that does not is replaced once: `CREATE INDEX CONCURRENTLY` for the new index, then `DROP INDEX CONCURRENTLY` for the old one. That is not a blocking rebuild, and `okm migrate check` accepts it (Q3, D306, #390). OKM1706 stays when prefixing is off.
- With `validation: true`, an unknown key on `insert`, `update`, upsert / `onConflict`, first-or-create, `insert.validate`, `insert.check`, `insert.pick(...).validate`, `insert.pick(...).check`, `insert.omit(...).validate`, `insert.omit(...).check`, `update.validate`, or `insert["~standard"].validate` is OKM1120 and names the key and the table (R1, D304). A typo-only `update` names the key instead of saying "update set is empty." `insert.check`, `pick(...).check`, and `omit(...).check` return rule issues and do not throw OKM1200 for a failed rule. An unknown key throws OKM1120 on those calls too, and the rule issues are lost. The Standard Schema `validate` throws that OKM1120. It does not return `{ issues }` for an unknown key. A failed rule on that surface still returns `{ issues }`.
- On a `versioned()` table, an update with `version` in `set` is OKM1120 (was OKM1190). A version string other than `"any"`, such as `"2"`, is OKM1120 (was OKM1121). The message says it must be an integer or `"any"`. Insert of `version` stays OKM1190.
- `okm generate` exits 1 when an error finding exists; the migration file is still written; stderr says `okm migrate apply` will refuse until it is fixed (Q8, #395). A warning-only finding stays exit 0.
- `okm pull` and `okm import drizzle` write relative imports with the `.ts` extension so Node type stripping and `bunx okm` can load the schema (R4, #401). `tsc` needs `allowImportingTsExtensions` with `noEmit`, or `rewriteRelativeImportExtensions`.
- An `update` on a `versioned()` table without `version` is a TypeScript error; the runtime OKM1120 stays when types are bypassed (Q5, D305, #392). Non-versioned tables are unchanged.
- `okm` exit codes follow the outcome. `0` is done or nothing to do. `1` is a command that ran and failed. `2` is usage or configuration (unknown flag, missing config, a Node older than 22.18). `3` is a decision the command will not ask (OKM1530, and a committed step that needs a person: OKM1553, OKM1555). `4` is a guard (OKM1850, OKM1852, OKM1855, OKM1859). `5` is a target that cannot be reached or a refused feature (OKM1802, OKM1803, OKM1811, OKM1812, OKM1843, OKM1844, OKM1846, OKM1854, OKM1860, and a lost connection). Every other code, including OKM1401, planner OKM1541, OKM1554, OKM1556, OKM1851, OKM1857, and OKM1858, stays `1`. A script that only checked non-zero still fails. A script that treated every failure as `1` now sees `2` through `5`.
- `okm migrate plan --json`, `okm migrate baseline --json`, and `okm catalog export --json` keep their previous fields inside the `okm.cli/1` envelope `data`. `parsePlanJson` reads `data` and still accepts a bare plan document.
- `okm build` and `okm dev` reject an unknown flag. They used to leave the rest of the line unread.
- A derived name longer than 63 bytes (index, constraint, sequence, check, trigger) keeps the same shape, a UTF-8 prefix, `_`, and 8 hex characters, but the suffix is now the 32-bit FNV-1a hash of the full name, not the first 8 characters of its SHA-256. The stored name of every such identifier changes once, so the next `okm generate` plans a change for it. Names that fit in 63 bytes are unchanged. Two long names that shorten to the same stored name stay OKM1023 (duplicate identity) and are never merged. The featureless app startup graph drops 2,415 minified bytes because `sha256.ts` leaves it (90,763 to 88,348).
- `schema()` resolves every cased name once: `snake` splits an acronym (`userID` is `user_id`), `casing: "camel"` is accepted, any other casing is OKM1060, and two fields that spell one SQL name are OKM1023. A drop and add that are one casing of each other is OKM1530 and names `.sqlName()` and `.renamedFrom()`, and a column rename also renames its identity sequence (#535, #548).
- Under composite tenancy, `index().unique()` leads with every tenant key, an ordinary index still leads with the first, a key already named moves to the front once, and two indexes that become the same one are OKM1023. `tenantIndexes` on a global table, or a tenant-index mark when the schema has no tenancy, is OKM1060, and OKM1706 on a `using` index names `index().global("reason")` (#546).
- A table named `capabilities` is OKM1023, because `db.capabilities` is reserved on the root client, a scoped client, and inside `tx()` (#546).
- `find`, `one`, and `page` reject a plain hidden key, an unknown key, a wrong filterable value, a bad `or()` branch, and a hidden `orderBy`, including inside `include`, and `page` rejects an unknown option and `relevance()` (OKM1120). The same plain hidden key and a bad `or()` are type errors on `count`, `exists`, `update`, and `delete`, while a filterable hidden column stays valid in `where` and `orderBy` (#549, #550).

### ✨ Added

#### contracts

- `DescribeResult` adds `parameters` (type OIDs in `$n` order) and `fields` (`name`, `typeOid`, `tableOid`, `attnum`). `columns` and `parameterCount` stay.
- `ExecuteResult.reported` is the driver command-tag count, or null when the driver reported none. Absent on fixtures that only set `count`. The caller-facing `count` stays `reported ?? rows.length`.

#### adapters

- postgres.js and PGlite `describe` return those fields and do not execute the statement. node-postgres, Bun.sql, and Neon still leave `describe` unset.
- `resultFrom` records the command tag on `ExecuteResult.reported`. postgres.js and Bun.sql use `count`. pg and Neon use `rowCount`. PGlite uses per-statement `rowCount`, and cumulative `affectedRows` only when `rowCount` is absent. An own field that is not a finite number is nothing; a later field is not a fallback.

#### runtime

- A connected client exposes `capabilities`, the same frozen object as the pool (`transactions`, `stream`, `listen`, `cancel`).
- `update({ where, set, limit, lock: "skip", version: "any" })` on a `versioned()` table skips the version check, bumps `version` by 1, and returns the claimed rows. A miss is an empty array. `version` stays required on every other versioned update. `version: "any"` without `lock: "skip"` and `limit`, an unrecognised version string, and a `version` key in `set` are OKM1120 (Q6, O-5, #393).
- `connect({ onWrite })` observes write units (`okm.observe/1`): buffered write, savepoint, and tri-state outcome events after commit or rollback, from one emission point shared with `hookm.onTransaction`. Normative shape in `docs/observer-events.md`. `db.flush()` waits for the `okmodel/observe` helper (app size gate).
- `okmodel/observe` exports `writeObserver()`, `flush()`, `OBSERVE_BUFFER_MAX` (10,000), and `observerBufferOverflow()` (OKM2200). The helper buffers per unit, calls exactly one of `committed` | `rolledBack` | `unknown`, isolates throwing and rejecting handlers via `onObserverError`, and settles tracked promises on `flush()`. Overflow drops the oldest unit without blocking the write path.
- `writeObserver({ keys })` names schema tables. Those writes append primary-key `RETURNING` when the statement is a simple insert, update, or delete, and put the values on `WriteEvent.keys`. `sql()` and `inspect()` show the extra clause. `describe()` labels the appended columns `"observer"`. A table with no primary key, or a name missing from the schema, is OKM1890 at connect and at plan time. Nested `RETURNING` (parent guard, versioned close, archive) is not rewritten. A caller result is unchanged: observer-only rows are hidden.
- Write events take `rowCount` from the command tag. Mode is `changed` for insert, update, and delete, `returned` when `RETURNING` ran, and `unknown` with `rowCount: null` when the driver gave no tag. An upsert stays `changed` and counts inserted plus updated rows.
- `find({ offset })` skips that many rows. The value is an integer from 0 up and is sent as a parameter.
- `okmodel/warnings` exports `warnings()`. Pass it to `connect({ warnings })`. In development, OKM2004 (offset past 1,000), OKM2005 (a limit whose order does not end in a unique key), OKM2007 (a value list past 500), and OKM2008 (an include whose row bound passes 10,000) each report once per call site. Production reports nothing until a level is set. `ignore` needs a reason. `onWarning` replaces the console.
- `raw(db, sql, params)` from `okmodel/pg` runs a typed raw statement. The overload is chosen when the second argument is a string; `raw(handle, cls, "read" | "write", fragment)` is unchanged. `RawStatements` (an empty interface, filled by `.okm/raw.d.ts`) types the params and rows, and a literal with no entry is a type error that says to run `okm raw sync`. The runtime looks the statement up by `rawStatementKey` in `.okm/raw.lock.json` (read on the first typed call, under `catalogDir`), encodes parameters and decodes rows with the codecs the typed API uses, and checks the parameter count (OKM1602). A statement missing from the lock, a lock that does not parse, or a result whose columns no longer match is OKM1601. A runtime with no file system calls `registerRawLock(lock)` once. A `write` statement runs on the primary and emits an `onWrite` event with `source: "raw"`, `op: "raw"`, `table: null`. `onQuery` sees reads and writes as `op: "raw"`. Inside `tx()` both kinds use the transaction connection. The runtime is a lazy chunk: the featureless app and the runtime entry gain no bytes (F7-3, #469).
- `trusted(client, "reason")` from `okmodel/pg` lifts the tenant check for typed raw on a `for()` client. The reason is required and shows as the observer `tag`. Without it, typed raw on a tenant client is OKM1702. Raw SQL has no archive filter and no hidden-column guard.
- `connect({ onQuery })` delivers one `QueryEvent` per statement, reads and writes, after the statement settles. With no observer the client does not build an event and does not read the clock. `queryObserver()` isolates a throwing or rejecting handler, waits on `flush()`, and overflows in-flight promises with OKM2200. `params: true` and `stack: true` opt in; sensitive, hidden, and tenant values are `[redacted]`. `toOtel(event)` returns `{ name, attributes }` with the same `db.*` names as `okmodel/otel`, plus `db.response.status_code` (the SQLSTATE) on failure. It imports nothing from OpenTelemetry and never emits parameters or tenant ids. `db.query.text` is included only when `statement: true`.
- `writeObserver({ tag })` and `queryObserver({ tag })` copy a tag onto each event. A tag is 1–64 characters from `[A-Za-z0-9_.:/-]`. Anything else is `invalid` when the helper is built.
- `okmodel/session` exports `sessionSettings({ key: { name, type, required? } })`. Types are `text`, `uuid`, `int`, and `bool`. `connect(url, { schema, session })` adds `db.with({ ...values })`, a typed client that sets those values with one `select set_config($1, $2, true), ...` statement as the first statement of the transaction a unit runs in, before any savepoint. `is_local` is always true, so a transaction-mode pooler cannot hand a value to the next client. A nested `tx()` never sets again, a read uses `BEGIN READ ONLY` on its routed endpoint, and `batch()` starts with the statement. `with()` composes with `for()` and `unscoped()` in any order, later `with()` calls add to earlier ones, and different values in one transaction set again before they run (D241, D312). A name needs a dot and cannot start with `app.tenant` or `app.unscoped` or be a built-in setting. A value that is not its declared type, an unknown key, a required key that is missing, and a client that never called `with()` when a key is required are OKM1709 before any statement. Read the value in SQL as `NULLIF(current_setting('app.user_id', true), '')` before a cast.
- `rlsTenancy()` and `sessionSettings()` share one scope pool wrapper (`src/runtime/tenancy/scope-pool.ts`). A queued `set_config` marks its scope as set, so the first statement of a `for()` transaction no longer sets it a second time. A rollback to a savepoint forgets the scope only when a set ran inside that savepoint. `for()` and `with()` reopen the client on the pool under every wrapper, so each composition wraps it once.
- `aggregate({ countDistinct: [fields] })` counts the different non-null values of each field per group and returns them as `countDistinct.<field>`. A group with only NULLs, and the one total row of an empty table, count 0. It takes the column types `min` and `max` take (D309, #506).
- `find({ distinct: true, select })` keeps one row per different combination of the selected fields, and NULL is one value. `find({ distinctOn: [fields], orderBy })` is Postgres only and keeps the first row of each key; `orderBy` must start with the same keys. Neither takes `include` or `search`, and `page` and `one` refuse them (D310, #507).
- `aggregate({ select: { name: { sum: "field" } } })` gives each aggregate its own flat, typed result key. An entry is one of `count: true`, `countDistinct`, `sum`, `avg`, `min`, or `max`, so one call can hold several aggregates of the same function and column. The list forms keep working beside it. A name that is a group field, a bucket `as`, a list-form key, or a prototype key is OKM1120 (D311, #508).
- `aggregate({ groupBy, having })` keeps the groups whose aggregates match. It is the `where` predicate form over `count` and the names in `select`: comparisons, `between`, `inList`, `notIn`, `not`, `or()`, and the text patterns on a text `min` or `max`. A NULL aggregate matches no comparison. `having` without `groupBy`, an unknown name, or another operator is refused before any SQL (D313, #509).
- `aggregate({ groupBy, orderBy })` orders groups by `count` and by the names in `select`, besides group fields and bucket names, each as `asc`, `desc`, or `{ dir, nulls }`. A `min` or `max` of a timestamp sorts as a timestamp. An unknown name is OKM1120 and lists the accepted names. Every other read that orders (`find`, `one`, `page`, `stream`, `include`, window helpers) already took `{ dir, nulls }`; they now have tests with NULL rows (D314, #510).
- `connect({ limits: { find, include, page, groupBy, max } })` opts in to default limits (M-7). Each key is a positive integer, optional, and independent: `include` and `groupBy` never take `find`'s value. A default applies only to a call that states neither `limit` nor `.all(reason)`: `find` (with `search`, `matches`, presets, and relation filters), a to-many `include` (including `manyThrough`), the `page()` size, and `aggregate` with `groupBy`. `max` is a hard ceiling for a written limit: above it is OKM1101, and `.all(reason)` goes past it. `.stream()`, `one`, `count`, `exists`, an `aggregate` without `groupBy`, update and delete limits, bulk write predicates, and `raw()` are untouched. Without `limits` nothing changes. `.inspect()` lists the `bounded` rule as `limits.find`, `limits.page`, `limits.groupBy`, or `limits.include`, and `QueryEvent.limit.source` reads the same. A bad `limits` is OKM1120 at connect.
- OKM2011 (`default-limit-reached`) joins the warning registry: in development, a read that used a default from `limits` and returned exactly that many rows warns with the call site, the key (`limits.find = 50`), and the fix. It never fires for a limit the call wrote, for `.all(reason)`, or for `page()`. The notice has a `limit` field.
- `orderBy` accepts one hop, a column of a to-one relation or `count` on a to-many, and a hidden or sensitive relation sort stays a primary-key cursor. That order with `distinct` or `distinctOn` is OKM1127, in `aggregate` is OKM1128, and a cursor that does not match the order is OKM1130 (#558).

#### tooling

- Capability key `query.countDistinct` is native on Postgres (D309), `query.distinct` and `query.distinctOn` are native on Postgres (D310), `query.namedAggregates` is native on Postgres (D311), `query.having` is native on Postgres (D313), and `query.orderNulls` is native on Postgres (D314).
- Capability keys `writeObserver.unit` (`transaction | batch`), `writeObserver.keys` (`returning`; closed profile `none`), and `writeObserver.rowCount` (`mixed`; closed profile `unknown`) are in the Postgres registry with proofs and closed-profile refusals.
- `queryObserver.timing` is native on Postgres with cost `query|decode`. Pool-queue wait is not measured, so `queueMs` stays null. The closed profile cost is `none`.
- OKM1890 refuses `writeObserver({ keys })` when a named table has no primary key or is not in the schema. OKM2200 warns when the write-observer pending-event buffer overflows.
- `okm --json` on every command prints one `okm.cli/1` document and nothing else. `--out <file>` writes a large `data` payload (`-` keeps it on stdout). `okm schema <command>` prints the JSON Schema for that `data`. The same files ship under `schemas/cli-1/`.
- Short flags for flags that already exist: `-h` help, `-V` version, `-v` verbose, `-c` config, `-t` target, `-o` out, `-n` dry-run on `migrate baseline`. `-f` is not a flag. `--allow-protected`, `--allow-pooler`, and `--replace` have no short form and are not read from the environment.
- `describe(schema).requirements` reports `minVersion.postgres` (the same floor as `minPostgres`), the extension list, the catalog features the schema uses, and a cost line for each emulated feature. `okm build`, `okm check`, and `okm doctor` compare that list with the Postgres registry exported from `okmodel/migrate`. A refused feature stops with OKM1860 and names the dialect, the feature, the first version that would support it, and the portable alternative.
- Global `--config <path>` on every `okm` command that loads a config; default discovery stays `okmodel.config.ts`. A missing file names that path and `--config`.
- `plan`, `apply`, and `status` on `okmodel/migrate` share the CLI migrate engine for CI and deploy without shelling out (D298).
- `okm migrate baseline` and `baseline(target)` from `okmodel/migrate` record the head snapshot as applied history on an existing database without DDL (D299). A managed mismatch is OKM1858 with the reconcile plan; unmanaged objects are reported and left alone; existing history is OKM1857; a protected target needs `--allow-protected`.
- `describe(schema)` on `okmodel/migrate` reports `minPostgres` and `extensions` (each with a reason). `okm doctor` and `okm check` refuse a server below that floor (OKM1802 / OKM1803) or missing a required extension (OKM1811) (D300).
- `bun run ci:report` prints job and step duration, queue time, the critical path, and re-run counts for recent `main` runs, and why each 0.9.1 pull failed a push.
- `bun run verify:fast` checks format, lint, types, layers, purity, docs, and the readme, then runs only the tests related to files changed since the merge-base with `origin/main`.
- `bun run ci:fail <pull>` prints the first failing job, its failing step, the last 60 log lines, and the one local command that reproduces it.
- `gate / check` compares `npm pack --dry-run --json` to a committed snapshot of packed files and the `exports` map (`scripts/pack-contract.ts`). A forbidden install script, a dependency, a required peer, or a missing `files` allowlist fails the check. Update the snapshot with `bun ./scripts/pack-contract.ts --update`.
- `bun ./scripts/verify-release.ts <version> [--recorded <path>]` downloads the published tarball and checks its version, the pack-contract file list, and `npm audit signatures`. With `--recorded` it fails unless the sha256 and file list match the record the release pack job wrote. Without `--recorded`, a rebuild of the tag is a warning and does not fail. The release workflow packs once, prints that sha256 in the job summary, uploads the record, publishes that tarball, and verifies against the record. `v0.9.1` not being on main is a warning.
- Postgres CI starts PgBouncer 1.26.1 (`edoburu/pgbouncer` v1.26.1-p0, pinned by digest) in transaction mode with pool size 1, in front of the topology, on the `needs: postgres` label and the full tier. Tests opt in with `OKM_POOLER_URL`. Suite shards keep the direct URL. A smoke test runs a query on each TCP adapter, checks that two sequential transactions share one server connection, and checks that a `SET` outside a transaction is visible to the next client. PgBouncer 1.26.1 supports `max_prepared_statements` in transaction mode (default 200).
- `okm migrate resolve <migration>:<step>` records a committed step a person finished, or marks it so the next apply tries again. The operand is the 0-based id `okm migrate status` prints. A protected target needs the protected-target allowance. There is no skip.
- `okm migrate status` JSON `data` adds `steps[]` (`id`, `kind`, `state`, `attempt`, `nextAction`) for committed steps that are in flight or broken. `id`, `kind`, and `state` are untrusted objects. The text table is unchanged, and a `steps` section follows when a row exists.
- `okm migrate plan --json` adds `operationClass` on the plan and on each step, `fromCatalogHash`, `toCatalogHash`, `planHash`, `requiresAck`, and `destructiveOperations`. `planHash` is the SHA-256 of canonical JSON for the dialect, the two catalog hashes, and each step's SQL as executed. It omits the target, timestamps, and the OKModel version. `requiresAck` is true when the plan class is `destructive`. Apply does not read it.
- Text read from a database, a database error, or a user query is an object with `untrusted`, `origin`, `text`, `truncated`, and `modified`. It is bounded and marked untrusted; this reduces risk and does not eliminate it. The human line is `untrusted <origin>: "<text>"`.
- A failed committed step is recorded in `okm_steps` (`started`, `failed`, or `retry`) and removed in the same transaction that inserts `okm_history`. OKM1553 means the probe cannot tell whether the step is applied. OKM1554 means resolve refused because the probe says it is not applied. OKM1555 means resolve needs explicit acceptance because that kind has no probe. OKM1556 means the statement changed after the step started.
- `okm --json` errors keep the six `okm.cli/1` fields and add `location`, `fixEdit`, `safeAlternatives`, `docs`, and `escapeHatches` when the producer or the registry has them. `fix` stays a string. A kind-only error such as `driver` stays at the six fields. `schemas/cli-1/errors.json` is the array schema. `okm doctor <code>` prints `docs/errors/<code>.md`.
- `okm protect add`, `okm protect remove`, and `okm protect list` read and write the user fingerprint store. `add` records the selected target. `remove` requires a terminal. `list` prints the stored fingerprints. The JSON data is the fingerprint, with `identity` null, and does not include the URL.
- Conformance cases are tagged portable or gated on a registry key or an adapter gate. A refused registry entry asserts that entry's code and alternative instead of running the body. A false adapter flag on a feature the registry still provides stays unsupported. `okm driver test` prints portable, gated, refusal, and unsupported counts. A test-only profile refuses every Postgres feature and turns the adapter flags off, and the portable minimum (connect, a read and write, error mapping) still passes on it.
- `renderAgentsBlock({ version, tenancy, protectedConfigured })` writes the managed AGENTS.md block: the docs paths inside the package, the safe command order (`okm check`, `okm migrate plan`, `okm migrate check`, `okm migrate apply`), and the never-list. It names only commands that exist. The block does not include a URL or a timestamp.
- `bun ./scripts/pack-size.ts` fails when the packed tarball grows by more than 400 KB over `tests/fixtures/pack-size.json`.
- `docs:check` also checks public-doc hygiene: front matter, links that stay inside the public set, a language on every code fence, and no hidden characters in the packed text. `bun run typecheck` compiles the public type surface and the `*.test-d.ts` consumer fixtures with TypeScript 7. `bun run ts6:check` compiles the same files with TypeScript 6.0.x (`typescript-editor`) and is not part of `bun run check`.
- A committed step may declare `-- probe: <SELECT>` above its statement. The probe is one read-only `SELECT` that returns a single boolean: true means the step is already applied. It runs inside `begin read only` and is rolled back. A built-in probe for the step's kind still wins, and a declared probe has no cleanup. `okm migrate resolve --applied` uses that probe. The probe is not part of the step's SQL hash or the plan hash.
- OKM1557 refuses a committed step that has no built-in probe and no declared probe, so a failure cannot tell whether the change is already in place. OKM1558 refuses an empty probe, a probe that is not one read-only `SELECT`, more than one statement, or a probe on a step that stays inside a transaction. `-- okm-allow` with a reason records that a failure in that step needs a person.
- A direct connection describes one statement when the driver cannot, including TLS chosen from `sslmode`. A pooler host is still refused.
- `okm raw sync` discovers static `raw()` calls imported from `okmodel/pg`, describes each statement without running it, and writes `.okm/raw.lock.json` and `.okm/raw.d.ts`. `--check` writes nothing and exits 1 when either file would change. `okm check` fails with OKM1604 when a call is missing from the lock, warns with OKM1605 when a lock entry is no longer called, and fails with OKM1601 when a target's signature no longer matches. A statement that is not a static string is OKM1603. A statement the checker cannot classify is OKM1602.
- A described column is NOT NULL only when it comes from a base or partitioned table, `attnotnull` is set, the column is not generated, no NOT NULL constraint on that column is unvalidated, and the statement has none of `join`, `union`, `intersect`, `except`, `lateral`, `with`, `values`, `rollup`, `cube`, or `grouping` outside strings, comments, and quoted identifiers. `as "name!"` forces NOT NULL and `as "name?"` forces nullable. The suffix is not part of the name. PostgreSQL 15–17 have no `contype` `n` row, so that check does not change them. On 18 a `NOT VALID` constraint sets `attnotnull` while NULLs can remain, and the column stays nullable.
- `okm init` writes starter files for one package (`okmodel.config.ts`, schema, client, scripts, and `.okm/init.json`) and does not connect. `okm generate init` still writes the first migration. A different installed driver is OKM1862, a missing non-interactive choice is OKM1863, a user-modified file is OKM1864, an unusable directory is OKM1865, a plan-hash mismatch is OKM1866, and schema or database tenancy is OKM1867.
- `okm init` in a workspace initialises the selected packages. One config per service, or one shared database package when the apps already depend on it. Two or more packages, or a package under an ancestor config, share lint, roles, and target names through `okmodel.base.ts`. That file has no database URL and no protected flag. Root scripts are added only when a task runner is already in use. `okmodel` is `catalog:` only when a pnpm catalog already lists it.
- A command loads the nearest `okmodel.config.ts` and prints that path. Two files at the same distance are OKM1891. `okm init` with several workspaces and no terminal is OKM1892. Two packages that share one migrations directory are OKM1893 and nothing is written.
- `okm check` lists each project warning ignore with its rule and reason. An ignore without a reason is a configuration error. Warning pages for OKM2004, OKM2005, OKM2007, and OKM2008 are generated with the error pages.
- `bun ./scripts/size-attribution.ts` prints minified bytes and a gzip share for each source module on every gated graph from `scripts/size.ts`. It fails when a total differs from that script. `--update` rewrites `tests/fixtures/size-attribution.json`. The pull-request job `inform / size` prints the delta and is not a required check.
- `bun ./scripts/dead-exports.ts` lists exports under `src/` that nothing in `src/`, `tests/`, or `scripts/` imports and that are not on the public API surface.
- `bun ./scripts/duplicates.ts` lists duplicate and near-duplicate function bodies and repeated large literals under `src/`.
- `okm check` and `okm migrate check` list every `-- okm-allow` line in the migrations directory: migration id, step, code, rule class, and reason. A destructive rule (a drop, a row-level-security weakening, a shortening or narrowing type change) is marked `DESTRUCTIVE`. `okm.cli/1` data adds `allows[]` for both commands (additive; `schemas/cli-1/check.json` and `migrate-check.json`). The reason is marked untrusted. OKM2300 warns on a reason shorter than 12 characters, made only of stop-list words (`ok`, `fix`, `test`, `todo`, `needed`, `temp`, `tmp`, `none`, `na`), or made only of the code repeated. It is an audit: nothing is refused and the exit code does not change. There is no new flag.
- `okm check` runs three schema warning rules offline: OKM2101 (`unindexed-foreign-key`, no index starts with a foreign key's columns, a composite index that starts with them counts), OKM2102 (`table-without-primary-key`), and OKM2103 (`unindexed-filter-column`, a column in a `filters()` allow or sort list or used by a preset with no index that starts with it; a primary key, a unique index, and the tenant prefix count). Each is medium severity, default level `warn`, phase `check`, evidence `static`. Findings print one per line and fill `warnings[]` with `place` set to `table` or `table.column`. Exit stays 0. `warnings.levels` sets `off`, `hint`, `warn`, or `error`; `error` exits non-zero with the rule code. A rule that cannot decide (an expression index, a preset that needs its arguments, a `filters()` field that is not a literal) stays silent.
- `filters()` keeps nothing at runtime, so `okm check` reads it from source with the `okm raw sync` lexer: the `raw.include` files (default `src/**`), the schema file, and the `tables` directory. Only literal `allow` keys and `sort` strings on a receiver bound to one `table("name", ...)` count.
- A project warning ignore takes an optional `target` (`events` or `orders.user_id`, SQL names). `okm check --json` adds `target` and `status` (`applied` or `stale`) to each `data.ignores` entry. An ignore for an OKM2101 to OKM2103 rule that matched nothing is `stale` and is also reported as a warning. `schemas/cli-1/check.json` gains those two optional fields.
- `okm doctor --bundle [--out <file>] [--force-file]` writes one local JSON file (`bundleFormat: 1`, sorted keys, default `.okm/doctor-bundle.json`) that a tester sends by hand. It needs no database and makes no network call, and the envelope carries no `target`. It holds versions (okmodel, Node, Bun), OS and arch, package manager, dialect and adapter packages with installed versions, the config file name, `.okm/` artifacts from a closed list with SHA-256, layout counts, the capability registry summary, and the codes and pass or fail per rule of the checks that need no database. It never holds a connection string, host, user, URL, table or column name, SQL text, row value, a path outside the project, or an environment variable value. An existing file is refused with exit 4 unless `--force-file`. `--bundle` takes no code and no `--target`. `okm schema doctor` and `schemas/cli-1/doctor.json` describe the document (X7, O-6, D307, #511).
- `okm agents status | update | remove [dir]` manages the `AGENTS.md` block between `BEGIN OKMODEL v<version>` and `END OKMODEL`, a thin `CLAUDE.md` `@AGENTS.md` import, and the packaged `okmodel` skill in `.claude/skills/okmodel/` and `.agents/skills/okmodel/` (D308, #513). Text outside the markers is never changed. A skill is written only when its tool directory exists or `--agents` names it, and the SHA-256 of each written file goes into `.okm/init.json`.
- `okm agents status` prints `current`, `stale`, `missing`, or `modified` per file, exits 1 with OKM1881 on drift, and warns when `CLAUDE.local.md` exists. `update` rewrites the block and any unmodified skill file. `remove` deletes the block and the files whose hash still matches. A skill file you edited is never overwritten or deleted.
- `okm init --agents <block|claude|agents|all>` writes the agent files with a shown diff, and `--no-agents` records that the project has none so init never asks again. Init asks only on a terminal. `--yes` or no terminal never installs agent files unasked.
- Agent file writes come only from the installed package. They print a plan and a diff, `--dry-run` writes nothing, `--plan-hash` pins the plan, and a change to an existing file needs `--yes` or an answer on a terminal (OKM1884, exit 3). Writes are atomic and go to a closed list: `AGENTS.md`, `CLAUDE.md`, the shipped skill files, and `.okm/init.json`. `.claude/settings*.json`, hooks, `.vscode/tasks.json`, `.cursor/rules`, and MCP entries are never written.
- Damaged or repeated `OKMODEL` markers are refused and never repaired (OKM1882, OKM1883). New codes: OKM1881 drift, OKM1884 needs a yes, OKM1885 refused content, OKM1886 refused path, OKM1887 file changed after the plan, OKM1888 damaged `.okm/init.json`. `schemas/cli-1/agents-status.json`, `agents-update.json`, and `agents-remove.json` describe the `--json` data, and `init.json` gains an `agents` section.
- The packed text scan (`docs:check`) covers every file under `skills/`, not only `skills/okmodel/SKILL.md`.
- `okm doctor --production` checks one target for misuse and changes nothing: every query runs in one `READ ONLY` transaction, and the output says `target <name>` and never the URL, host, user, or password. Each finding has a stable id, a severity (`fail`, `warn`, `ok`), and a one-line fix. The exit code is 1 when any finding fails (OKM2204), 2 when several targets exist and no `--target` is given (OKM1853), and 5 when the target cannot be read. `--json` returns the `okm.cli/1` envelope with `data.production`. Findings: `target-protection` (fails unless the config sets `protected: true`; a name or `NODE_ENV` is never read; OKM2202), `pooler` (warns, fails with `--allow-pooler`; OKM2203), `okm-meta` (fails when absent; the doctor cannot see `connect()` options such as `requireMeta`; OKM1520), `role-privilege` (superuser or BYPASSRLS fails; OKM1707), `role-owns-tables` (warns), `role-config` (with `config.roles`; OKM1707), `lock-timeout` and `statement-timeout` (a value of 0 warns; apply's own lock timeout is the one reported; OKM2201), `server-version` (outside 15 to 18 warns above and fails below; OKM1803), and `extensions` (installed versions; OKM1811). The exposure check is not built: the catalog does not record `validation` (D315, #523). `--allow-pooler` is accepted on `okm doctor` only with `--production`.
- OKM1709 is registered with a page. `session.local` is native on Postgres in the capability registry and `SESSION_SETTINGS` reports the scope by dialect family: `transaction` for Postgres, `session` for the MySQL family, `none` for SQLite. `assertSessionSettings("mysql" | "sqlite")` refuses with OKM1860 and names column, composite, or path tenancy. `docs/capabilities.md` lists the table.
- `okm pull --casing snake|camel` writes `sqlName` when the key does not spell the database name. `okm import drizzle` no longer requires Relations, detects casing from the flag, the builders, then the config, and keeps a docs-shaped index and column unique under those names (#557).
- `okm pull --import-ext js|none` sets the relative specifier (the default stays `.ts`). A partial index is emitted with `index()`, a non-default btree operator class is kept, and `.name()` is written when the database index name is not the generated one (#545, #555).

#### docs

- [Observer events](docs/observer-events.md) freezes `okm.observe/1` (write, savepoint, outcome) for `connect({ onWrite })` and documents `writeObserver()` on `okmodel/observe`. `keys` appends primary-key `RETURNING`. Row counts record the command tag each driver exposes. Postgres costs are `returning` and `mixed`. The closed profile stays `none` and `unknown`.
- The same page documents `QueryEvent`, `toOtel()`, the `tag` option, and `queryObserver.timing`. `queueMs` is null because no driver reports pool-queue wait.
- Docs: [Adopt an existing database](docs/adopt-existing.md) and the handbook page cover pull, generate, then baseline.
- A describe spike records, per driver and Postgres 15–18, whether parameter OIDs, column names, column type OIDs, and table OID plus attnum can be read without executing the statement. The notes were `docs/describe-spike.md` (git history). The scripts under `packages/spikes/describe/` are not packed.
- [When a migration fails](docs/migration-failure.md) records what a failed Postgres apply does, the `okm_history` and `okm_steps` columns, the step id, and why there is no skip.
- `bun run docs:errors` writes `docs/errors/<code>.md` for every registry code. `docs:check` fails when a page is missing or differs from the registry. A code that needs a server says `Example: needs a database`.
- [Untrusted text](docs/threat-model.md) records the bound, the origins, and the plan hash.
- The testing notes describe the portable and gated conformance split, the profile that refuses every capability, and what a new dialect ships before it claims a gated feature.
- The published tarball includes the public guides, `docs/errors/<code>.md`, `docs/index.md`, and `skills/okmodel/SKILL.md`. Planning notes stay out of the tarball. `okmVersion` on each page is filled from `package.json` when the tarball is packed. The committed pages keep the train version, so a pre-release bump does not rewrite `docs/`.
- `docs/index.md` is the pointer index: one line per public page, the command list, and the error-page range. `bun run docs:index` rewrites it. `docs:check` fails when the file is stale.
- [Roles](docs/roles.md) is the least-privilege recipe for an agent: `GRANT pg_read_all_data` for inspection, and a separate migrator role with `CREATE` on the schema. It does not use `default_transaction_read_only`.
- [Threat model](docs/threat-model.md) records what agent use is defended against and what is not. Each defense names the feature or the test behind it.
- The site skill page reads `skills/okmodel/SKILL.md`. That file is the copy an install finds at `node_modules/okmodel/skills/okmodel/SKILL.md`.
- The linter page, [When a migration fails](docs/migration-failure.md), and the OKM1557 and OKM1558 error pages describe a declared `-- probe:` and when a committed step must have one.
- The CLI reference describes workspace `okm init` and nearest-config discovery. OKM1891, OKM1892, and OKM1893 have error pages.
- The guide awaits `userFilters.parse(request.query)` and passes the result to `find` with a limit. `parse` is asynchronous because the parser loads on first use (Q10, #397).
- [Capabilities](docs/capabilities.md) is generated from the Postgres feature registry. A feature whose proof title does not pass the registry proof check is `unverified`. `docs:check` fails when that page, a `<!-- support: key -->` block, or the step-kind table in [When a migration fails](docs/migration-failure.md) disagrees with the code.
- [Warnings](docs/warnings.md) records the levels, the development defaults, and the four static rules.
- [Size](docs/size.md) records where the gated bytes go. It is an internal note and is not packed. The unused-export and duplicate-group list was `docs/size-audit.md` (git history).
- [Warnings](docs/warnings.md) lists OKM2101, OKM2102, and OKM2103, the `target` ignore, the stale report, and when each rule stays silent. Pages for the three codes are generated with the error pages.
- The guide, the CLI reference, the threat model, and the offline-first note describe `okm doctor --bundle`: what the file holds, what it never holds, and what `checks` does not cover (D307).
- The guide and the CLI reference describe `okm agents`, `okm init --agents` and `--no-agents`, the managed block, the closed list of writable paths, and a `CODEOWNERS` recommendation for `AGENTS.md` and `.claude/`. OKM1881 to OKM1888 have error pages (D308).
- The guide, `docs/production.md`, `docs/roles.md`, the CLI reference, the known limits, and the threat model describe `okm doctor --production`, its finding ids, and what it cannot see (D315). OKM2201 to OKM2204 have error pages.
- `docs/guide.md` and the handbook page `operate/session-settings` cover `okmodel/session`. The guide says it does not authenticate: a role that can run SQL can set the same names. D312 records the decision.
- The Limits handbook page, the OKM2011 error page, and the OKM1101 and OKM1105 pages describe `connect({ limits })`. [Observer events](docs/observer-events.md) and [Warnings](docs/warnings.md) cover the limit source and OKM2011. `okm doctor` does not report limits yet, and `filters().parse` takes no clamp from `limits.max`: both are follow-ups in the plan.

### ♻️ Changed

- CI reads Bun `1.4.3` from `.bun-version`. The kill-storm wedge in Bun.sql is still there on that version.
- `bun run pack-contract` stores Bun content-hash chunks as `dist/shared/*.js` and `dist/tooling/shared/*.js`. The count of each name stays exact, so a different hash passes and a new or removed chunk fails. `bun run verify:fast` warns when the local Bun differs and still exits 0.
- `gate / check` always runs (`if: always()`), keys concurrency on the pull request number (or the commit on `main`), and requires the full tier for `full-ci`, a `chore(release)` title, a change under `.github/workflows`, or a push to `main`. A no-op label event mirrors the last gate result for that commit instead of reporting Success from a skipped job. Plan: [docs/github.md](docs/github.md).
- The drivers CI group is three shards (`drivers suite`, `drivers rest`, `drivers-conformance`). The pglite conformance report and the live compatibility table check sit on the conformance shard; the fast path keeps a cheap case-list sync. Driver and error suites open PGlite from a prepared data directory instead of running initdb on every pool.
- postgres.js kill-storm uncaught exceptions are documented as an upstream limit (B-02): a minimal postgres.js-only reproduction lives in `docs/postgresjs-kill-storm.md`, known-limits and the Drivers page recommend `okmodel/pg/pg` or `okmodel/pg/bun` where failover is expected, and the adapter's process listener is described as damage control rather than a fix.
- A pull request that only changes `docs/` or `site/` skips the runtime test matrix, Postgres, the type-cost step, and attest. `gate / check` stays the required status and counts that skip as a pass only when the filter says those jobs are irrelevant.
- CI builds `dist` once and uploads it. Jobs that need the build download it. Jobs that do not need it skip the build. Bun's install cache is on every install, and typecheck keeps a TypeScript incremental build.
- The topology CI group is two shards. Topology tests open PGlite from a prepared data directory instead of running initdb on every database.
- Tier 1 runs on every pull request push: format, lint, typecheck, the unit tests, property tests at a quarter of their count (`OKM_PROPERTY_SCALE`), and the size gate. Tier 2 (type cost, the editor check, attest, runtimes, the temporal matrix, package checks, Windows, Postgres 15 and 18, and the `drivers-conformance` group) runs with the `full-ci` label and on every push to `main`. A later commit on `main` does not cancel the run in progress. A failed `gate / check` on `main` opens an issue.
- Docs: `connect({ hookm })` is an array; a single observer object or a `hooks` key does not register observers.
- `okm migrate check` prints, after `ok N migrations`, that an empty-table replay does not catch a step that fails only on real data: `NOT NULL` on a populated column, a unique index over duplicates, or a check over existing rows (Q4, #391).
- The Release workflow runs on a `v*` tag. Before any build it requires the tagged commit to be an ancestor of `origin/main`, the tag to match `package.json`, and a `## v` changelog section. It then runs the Postgres suite, the pack contract, and `npm stage publish` with provenance (npm 11.15 or newer, Node 22.14 or newer). A dispatch with `publish` false checks `main` and refuses a tag that is not on `main`. The publish job is the only one with `id-token: write` and `contents: write`, and it uses the `release` environment. No npm token is stored.
- OKM1601 now also covers a typed raw statement missing from the lock or a lock that does not parse. OKM1602 names the typed raw parameter count. OKM1702 covers typed raw on a `for()` client and the `trusted()` escape. The doctor text and `docs/errors/` pages are regenerated.

#### runtime

- Thrown `summary` and `fix` text no longer names a bypass. `all()`, `unscoped()`, `--allow-protected`, and `--allow-pooler` stay on `escapeHatches`, which requires a human-written reason.

#### tooling

- The adapter incremental size gates are raised by decision on 2026-10-21 after the size audit: postgres.js 16,000 to 17,000 and PGlite 12,010 to 12,700 minified bytes. One-time increase. The featureless app and runtime entry gates are unchanged.
- Registry `fix` is the primary remedy. A bypass moves to `escapeHatches`.
- The migration planner takes a dialect lowering object. Postgres plans stay the same. Feature support and refusal are questions on that object. The planner does not import the feature registry; the dialect object does.
- Table, column, and constraint changes lower through that dialect. One logical change can be several statements. Postgres plans stay the same, including a validated check before `SET NOT NULL` on an existing column.
- Index create, drop, and rename lower through that dialect. Postgres still builds and drops an index on an existing table concurrently. The planner still waits to drop a replaced index until the new one is built. Plans stay the same.
- Enum, domain, and extension changes lower through that dialect. Adding labels, replacing an enum, and swapping a domain check can be several statements. Postgres plans stay the same, including a non-transactional `ADD VALUE` and an unverified extension upgrade.
- Function, trigger, view, policy, role, and grant changes lower through that dialect. One policy can be several statements. Postgres plans stay the same, including `CREATE OR REPLACE` for a compatible function or view body.
- The planner no longer imports Postgres SQL. Sequences, check swaps, and backfill `UPDATE`s lower through the dialect. Postgres plans stay the same.
- A committed step that fails is not run again when Postgres cannot prove what landed. The next apply probes a concurrent index, a concurrent drop, a constraint, a constraint validation, or an enum value. An INVALID concurrent index is dropped and rebuilt. Any other kind stops until a person resolves it. Transactional steps and backfills are unchanged.

#### docs

- Handbook quotes of OKM1101, OKM1102, OKM1105, OKM1701, and OKM1850 match the remedy text.

### 🔥 Removed

- Deno is not a supported runtime. Portable checks run on Node and Bun, and the runtime entry is imported as an edge bundle on Node (D297).

### 🐛 Fixed

- `describe()` keeps a numeric `minPostgres` already on the input (`max` with the computed floor), and index opclass scan reads every `*_ops` token case-insensitively, so `describe(describe(s))` keeps 17 and 18, a description's floor does not fall to 15, and a later `gist_trgm_ops` after `text_pattern_ops` still reports `pg_trgm` (R5, #402).
- `okm migrate check` and `okm check` reprint table checks (including picklists) on the connected server before planning, so an author `IN (...)` spelling is not permanent OKM1547 or a NOT VALID/VALIDATE swap against `pg_get_constraintdef` (R2, #399, D128). Check `columns` are left out of the plan comparison when an author check omits column handles.
- `okm check` checks the Postgres major before author drift and required extensions after it, so a pending migration that creates an extension still surfaces OKM1520 instead of OKM1811. An extension an applied or pending migration creates is not refused as a missing install; when the package is absent from the server, OKM1811 points at `okm migrate apply`. Several targets and no `--target` print `server checks skipped: N targets, pass --target <name>` from `okm doctor` and `okm check` (#400).
- Validated `insert` / `update` handles expose `~plan` again, so `batch()` and `isolation()` work with `validation: true`. A failing rule inside a batch rolls everything back and reports OKM1200 with `issues` and `batchIndex` (D302, Q1).
- The linter no longer refuses the planner's own `NOT VALID` then `VALIDATE` pair when the check is on a column added in the same migration with a constant default (or nullable without a default). A validate on an existing column, or after a volatile default, stays OKM1531 (D301).
- The expand/contract type-change drop recipe no longer puts `-- okm-allow OKM1512` on `DROP TRIGGER` (that code does not fire there and was OKM1510). The trigger needs no allow; the function keeps OKM1515 and the column keeps OKM1512, under a name header so the first statement is a step (B-36).
- `testing()` plain-populates materialized views after migrate, and `isolation()` falls back to a plain refresh when a concurrent refresh says the view is not populated, so `refresh: "concurrently"` works inside the harness (B-34).
- Composite tenancy factories generate a distinct uuid per key, honour an explicit full key, and refuse a partial one instead of copying one key onto another; `isolation()` flip inserts skip identity columns so `lists.id cannot be written` no longer fails (B-32).
- Documented that LIFO PgBouncer on a non-heuristic port can pass the pid probe: mark it with `?pgbouncer=true` (or a `pooler` / `pgbouncer` host). Apply does not warm-and-hold a second backend (B-41).
- The statement parameter ceiling is 65,533 so OKM1126 fires before postgres.js's `MAX_PARAMETERS_EXCEEDED` at 65,534 (B-48).
- A node-postgres call with `timeout` or `signal` removes its checkout `error` listener, so repeated timed calls do not stack listeners on a pooled client. A call that reaches its deadline while waiting for a connection is refused and does not run. A cancel that does not settle destroys that client, so the pool can serve the next call after a kill storm.
- After an external-table re-stamp, `okm migrate status` stays `current`, `generate` stays `no changes`, and `okm migrate check` no longer fails with OKM1549 when the only catalog drift is external columns (B-45).
- `okm migrate check` reprints domain checks before planning, so a non-canonical author check such as `VALUE > 0` is OKM1552 only and not permanent OKM1547 when `generate` says no changes (B-37).
- A trigger `WHEN` that names `OLD` and `NEW` no longer fails `okm check` / `okm migrate check` with "expression contains variables of more than one relation"; introspection reads the predicate from `pg_get_triggerdef`, and those columns are ordinary table dependencies (B-46).
- `defineConfig({ namespace })` places a trigger's called function with the catalog, so generate/apply/check no longer fail OKM1020 for a missing function in `public` (B-47).
- The guide roles flow on a fresh database no longer fails with `SAVEPOINT can only be used in transaction blocks` during provision: schema ownership runs without a savepoint when no transaction is open, `CREATEROLE` is checked on the connecting user (not the managed migration role), and a failed provision drops empty bootstrap tables so a retry is clean (B-30).

#### contracts

- `Insert` omits defaulted and nullable columns, and `Update` accepts any subset of the writable columns, matching `insert()` and `update()`. A missing required column and an unknown key stay type errors (R7, #404).
- `ColumnDefinition` adds the optional `unvalidatedNotNull` (the constraint name). Introspection sets it on PostgreSQL 18 for a column whose NOT NULL constraint is `NOT VALID`. It is absent otherwise, so no existing catalog changes its document or hash (D316).

#### dialects

- A numeric default given as a JavaScript number, such as `t.numeric().default(0)` on the string codec, is OKM1210 at `schema()`. The message says the value must be a decimal literal. A string default such as `"0"` still describes.
- Introspection reads a PostgreSQL 18 `NOT NULL … NOT VALID` constraint (`pg_constraint` `contype` `n`, `convalidated` false) instead of treating `attnotnull` as proof. The column stays NOT NULL and records the unvalidated constraint. When the schema says NOT NULL, the plan is one `VALIDATE CONSTRAINT` step. When it says nullable, the plan is `DROP NOT NULL`. PostgreSQL 15 through 17 read as before (D316).
- Column handles in `sql` and enum or domain type names go through one identifier path, so a mixed-case name, a space, or a quote stays one quoted name (#534).
- An array picklist checks that every element is one of the values. `.unique()` on a gin or gist index is OKM1060 at `schema()` (#537, #545).

#### adapters

- A Bun.sql pool that answers `connection must be a PostgresSQLConnection` after `pg_terminate_backend` is replaced. The next call dials again. Pool `close()` returns within a second when Bun's own `close()` does not (oven-sh/bun#46166). Still present on Bun 1.4.3.
- Bun.sql stamps SQLSTATE 08006 on a dead socket (`Connection closed` or `connection must be a PostgresSQLConnection`), so the failure is `unavailable`. A commit already `outcome_unknown` stays OKM1401 (#567).
- A node-postgres pool does not retry a read after the connection fails. The killed client is discarded (#568).
- `db.capabilities` is frozen. A write to a driver flag is rejected (#546).
- PGlite loads a declared contrib extension before wasm (#554).

#### runtime

- `where`, `orderBy` (including `relevance()`), and search accept `hidden({ filterable: true })` in the type. A plain `.hidden()` column stays a type error there, and the column stays off the row (Q7, #394).
- Search of a plain hidden column names the opt-in: `hidden({ filterable: true })`.
- A write observer unit is tracked per transaction, batch, or autocommit statement instead of per client. Two transactions that overlap on one client no longer mix their events or lose an outcome (G-8, #525).
- `onQuery` reads inside a savepoint share the transaction's unit id, and the `params` of a successful write statement are redacted for hidden and sensitive columns (G-8, #525).
- A read the topology serves from a replica is labelled `{ endpoint: <name>, role: "replica" }` in `onQuery`, not `primary` (G-8, #525).
- A validated row is branded for its table, so a row sealed for one table does not skip another table's rules, and a batched OKM1200 keeps the stack of the check that threw. `find`, `one`, and `count` reject an unknown option beside a valid one, and `update` with `version: "any"`, `lock`, `limit`, and `{ allow }` on a guarded column typechecks (#560, #562).

#### tooling

- The managed `AGENTS.md` block and `skills/okmodel/SKILL.md` no longer name `--accept-destructive`, a flag that does not exist. They name the guards that do: `--allow-protected`, `--accept-unverified`, `--allow-pooler`, and `-- okm-allow` lines in migration files. `renderAgentsBlock` and `docs:check` now refuse a long flag no command accepts, so the text cannot drift again. The threat model, roles, and protection pages say that a destructive step is allowed only by its `-- okm-allow` line.
- A protected-target refusal names the match: project config, a store fingerprint, or both.
- `okm migrate check` reuses an extension that is already installed. The replay moves it into the scratch schema for the transaction, and `ROLLBACK` restores the schema apply left, so a declared extension still passes after apply (R6, #403).
- `okm ext check` prints the extension name in the declared column when the pin is omitted. A pin still prints that version or floor (R6, #403).
- `okm migrate check` refuses a `uuidv7()` default on PostgreSQL 15, 16, and 17 with OKM1812 and the fix `uuidv7() needs PostgreSQL 18 or higher. minPostgres: 18.` PostgreSQL 18 replays that default (R6, #403).
- `lint / pull request` assigns the open train milestone when `Closes #N` has none. `0.10.0-next.N` uses milestone `0.10`. The issue and the pull request both receive it.
- A no-op CI event mirrors the last finished `gate / check` and skips a cancelled run, so two label events that cancel each other do not fail the gate when an earlier run succeeded.
- A failed `CREATE INDEX CONCURRENTLY` is dropped before apply returns, so the target does not keep an INVALID index. When that drop fails, the error names the index and `DROP INDEX CONCURRENTLY`. A later apply still drops a leftover invalid index and rebuilds it (Q4, #391).
- `testing()` drops the catalog it applied when the harness finishes, in reverse dependency order. An `ignored` object is left in place. `migrate: false` drops nothing (Q9, #396).
- The packed-tarball size check runs for this repository. A fixture passed to `pack-contract` with `--root` does not need `tests/fixtures/pack-size.json`.
- `okm check` reports a PostgreSQL 18 `NOT NULL … NOT VALID` constraint as drift (OKM1520) and names the column, even when no row holds NULL. `okm pull` writes that column `.nullable()` with a comment and lists it under `not validated`. A dependent catalog's `okm check` treats such an external column as stale (OKM1841). The linter reports its `VALIDATE CONSTRAINT` as OKM1531 with the reason `validates a NOT NULL constraint`.
- `okm push` refuses a plan that drops a column or a table that holds a row (OKM1898); `--allow-data-loss` applies it and prints `dropped <object>`, while an empty column or table still applies with no dropped line. A drop `.okm/pull.json` lists stays OKM1897, and dropping a unique or primary-key constraint alone is applied (#563, #564).
- `okm check` reports a reserved column or index name as OKM1122, as `okm push` does, unless `.okm/pull.json` already lists that name. `okm pull` writes that record at the project root even with `--out`; a scratch pull or another target's `--schema` leaves it, and `--out` of the same database refreshes it (#561, #562, #563).
- OKM1894: `testing()` found a table, type, or extension that already exists. Use an empty database, or `migrate: false` (#542, #561).
- OKM1895: the command line was not accepted, including `--json` usage and a missing config file. `okm --help` and `okm <command> --help` list what is accepted (#542, #566).
- OKM1896: a check, picklist, domain check, generated column, or btree expression is reprinted on a temporary table, and this session cannot create one. Point the command at a writable primary; the role needs `TEMP`, not `CREATE` on the schema (#552).
- OKM1897: `okm push` would drop a column or constraint that `okm pull` listed under not pulled yet. Those objects stay, because pull did not write them (#561, #563).
- OKM1898: `okm push` would drop columns and tables that hold rows. Keep them, or pass `--allow-data-loss` (#563, #564).
- OKM1899: `okm migrate apply` and `okm push` refuse a table that already owns `okm_meta`, `okm_history`, `okm_backfill`, or `okm_steps` and is not okm's ledger, before any step. The message names the schema and the table (#570). A table with every ledger column, including extra ones, is still the ledger.
- `okm migrate apply` honors `minPostgres` and refuses a feature the registry refuses, using that entry's code when it is OKM1861 or OKM1868 through OKM1879. Any other refusal stays OKM1860, and a missing dialect method or a lowered statement the planner cannot trust is OKM1559 (#566, #568).
- Apply of `uuidv7()` stays OKM1812 when the function is missing, including when `minPostgres` is set, and a hand-installed function still applies. A using-index reprint that fails because the operator class is not installed yet keeps the author text, so check reports the pending extension as drift (#566).
- `okm check`, apply, and push reprint a check, a generated expression, and a btree index expression until the text matches what Postgres stores, so a `CASE` newline is not OKM1122 and an INVALID index is omitted from the live catalog. `CREATE UNIQUE INDEX … IF NOT EXISTS` still raises OKM1528 and OKM1529, and the empty-replay line also names a foreign-key validation and a cast (#545).
- Cleanup of a failed concurrent index drops that index in the table's schema and does not treat another session's build as its own. OKM1812 step numbers count from 1, a lock timeout tells you to run `okm migrate check` again, and an index another session is still building says to wait for that build (#545, #566, #568).
- The planner drops an index before the column it covers, keeps both foreign-key actions, does not drop an identity sequence when its table is renamed, and treats an added enum label as applied (a removed or reordered label stays OKM1548). A trigger `WHEN` is reprinted before compare, `okm check` reads views on the namespace `search_path`, and an existing unique index that covers the new one is not OKM1529 (#537).
- A column or table rename does not rewrite a function body or a trigger `WHEN` in place. A function with the same signature is replaced, and a trigger whose `WHEN` changed is dropped and created; checks, indexes, and policies still rewrite in place (#548).
- `okm migrate check` does not move an installed extension into the scratch schema, and reprint uses temporary objects instead of `okm_expr*` in the live schema. `COMMIT`, `END`, `ROLLBACK`, and `ABORT`, including `WORK`, `TRANSACTION`, and `AND [NO] CHAIN`, are OKM1551, and `okm push` refuses a plan that weakens row-level security as OKM1510 before any statement (the allow line is OKM1550) (#532).
- An extension installed outside the table schema is found from a column type or an index operator class, and apply puts that schema on `search_path`. Unquoted `CREATE EXTENSION` names are folded, `extension(name, { schema })` creates the schema inside check, an operator class is mapped by method, and a role that does not own the extension gets OKM1814 (#552, #554, #557).
- `okm check` and `okm doctor` skip OKM1811 before the initial migration when the package is available, and they still report it after `DROP EXTENSION` on an applied database. A role that cannot install an extension named in a pending migration is OKM1811, and `describe()` reports uuid arrays, column tenancy, and the `uuidv7` case (#552, #554, #561).
- `okm pull` writes a generated-always integer primary key as `t.integerIdentity()`, lists a reserved-word column, constraint, or index under not pulled yet instead of aborting, and stores an unnamed Drizzle index as `{table}_{columns}_index`. A citext check reprints by installing the extension type and rolling that install back, with the extension schema on `search_path` (#561, #562).
- `okm pull` lists unmanaged row-level security and does not drop it after baseline, appends `Name` to a binding that shadows an okmodel import, and omits a cross-schema foreign key it did not read (two schemas that share a table name are OKM1023). `--schema billing` rewrites a key to `public.users` as `.references("users")`; repeating `--schema` writes nothing (OKM1023 when the name is in both, OKM1021 when the target is outside the one namespace) (#555, #562).
- `okm` exits when stderr is closed (EPIPE) instead of writing again and spinning. A dangling agent skill link is refused before `okm init` writes (OKM1886), `okm doctor --bundle` refuses a symlink that leaves the project (an existing file without `--force-file` is OKM1855), a second `okm generate` lints the pending migration again and prints each finding once, `protected.json` is mode 600, and `writeObserver` refuses an unknown option (#542).

#### docs

- Known limits names `postgresjs-kill-storm.md` again. The name is text, not a link, and the file stays out of the published tarball.
- Known limits, the migrate-check page, the CLI reference, and the external-catalog page describe the PostgreSQL 18 `NOT NULL … NOT VALID` state. D316 records what each command does with it.
- The observer page says `seq` has gaps after a savepoint rollback, that a unit is one transaction, batch, or statement, and how a replica route is labelled (G-8, #525).

### 🔒 Security

- A store fingerprint blocks a state-changing command when there is no terminal (OKM1859, exit 4), including when that invocation passed `--allow-protected`. Project-config protection still honors `--allow-protected`. Deleting `protected: true` does not delete the stored fingerprint. A terminal is friction, not proof of a human. The ceiling is [Protection](docs/protection.md).
- A postgres.js generic or aborted-connection failure on a statement whose table has a sensitive column no longer leaves `parameters` or `args` on `error.cause` when the driver omits `table` (B-33 residual, #364).
- `SECURITY.md` names the disclosure address, the report policy, and supported lines (the current 0.x minor and the previous minor, 0.10.x and 0.9.x). [Using OKModel safely](docs/using-okmodel-safely.md) covers lockfile pinning, a minimum release age, and what provenance does not prove.
- `inspect()` redacts a write the way a read does, and `explain()` sends the real parameters and then replaces hidden and sensitive values in `params` and in the plan text. Batch `onQuery` params and a page cursor redact from the statement's own table, so a concealed value or a tenant id is not left in clear text, and an OKM1210 message for that column does not contain the value (#551, #560, #562).

## v0.9.1 — 2026-10-17

### 💥 Breaking Changes

- Breaking-ish: now refused — a backslash in `fragment` / `raw` template text is OKM1125. Pass the value as an interpolation (B-01, D287).
- Breaking-ish: now refused — an unknown key on `insert`, `update`, upsert / `onConflict`, or first-or-create is OKM1120 and names the key and the table (B-39, D291).
- Breaking-ish: now refused — a finished statement with more than 65,535 parameters is OKM1126 (count and limit in the message) instead of a retryable `unavailable` (B-40, D292).
- Breaking-ish: now refused — an unknown CLI flag is an error; `okm <command> --help` lists that command's flags (B-26, D289).
- Breaking-ish: now refused — an `update` that would set a tree parent to the row itself or to a descendant is OKM1120 when `where` is the primary key (B-10, D295).

### 🔒 Security

- A backslash in a composed fragment can no longer desync the literal guard and escape a tenant filter (B-01, D287).
- A unique, foreign-key, or check failure on a table with a sensitive column no longer puts the value in `error.cause` (`detail`, parameters, `where`, and `internalQuery` stay off). Tables without sensitive columns keep today's cause. `includeValues` remains the explicit opt-in (B-33, D291).
- With `defineConfig({ roles })`, managed functions revoke `EXECUTE` from `PUBLIC` and grant it only to the app role, so the reporting role cannot execute them (B-31, D293). Provider-specific role checks (RDS, Cloud SQL, Supabase) follow in M-4.

### 🐛 Fixed

#### dialects

- `filters()` OKM1123 uses the calling table's own columns for allow/sort, and replaces per-table hidden marks when the same SQL name is redefined, so a prior `.hidden()` no longer poisons later suites that reuse `tasks.title` (and the same pattern for relation targets).

#### runtime

- A statement with more than 65,535 parameters fails with OKM1126 (count and limit in the message) instead of a retryable `unavailable`. The limit is for the whole statement, including filters and `inList` (B-40, D292). Split from the write-safety work on #339 when the combined change grew the featureless app by more than 100 B.
- An `update` that would set a tree parent to the row itself or to a descendant is OKM1120 when `where` is the primary key (B-10, D295).
- A throw from a custom `routing.select` keeps an `OkmError`'s kind; a plain throw becomes kind `invalid` instead of `driver` (B-35, D295).

#### adapters

- Bun.sql no longer parks a reserved handle for the next checkout, so concurrent scoped units after a backend kill keep separate sessions and tenant settings (B-03, D288).
- A reset or release failure after a statement or `COMMIT` completed destroys the connection and does not fail the call on Bun.sql, node-postgres, or Neon, so a committed write is reported as committed and `afterCommit` still runs (B-04, D288).
- node-postgres maps `Client has encountered a connection error and is not queryable` to a lost connection (`CONNECTION_CLOSED`), matching Bun.sql's message-only closed texts (D288).
- Bun.sql `reserve()` stamps code-less closed-socket texts (`Connection closed`, `connection must be a PostgresSQLConnection`) with SQLSTATE `08006`, so a checkout that fails before the reserved-handle guard classifies as `unavailable` instead of `driver` (B-03, D288).
- postgres.js caps reconnect backoff under 1 s with jitter, defaults `timeouts.acquire` to 10 s (OKM1846), swallows `nextWrite` on a null socket (Bun and Node), and rebuilds the pool so a kill storm's first OK read arrives within 3 s (B-02, B-43, D294). Other uncaught exceptions still print and leave a non-zero exit so `okm migrate check` / `apply` refusals are not reported as success on Bun.
- node-postgres defaults `timeouts.acquire` to 10 s and keeps an idle/checked-out client `error` listener that logs on the notice path without throwing, so a backend kill of an idle client does not crash Node (B-44, D294).

#### tooling

- CI copies the milestone from `Closes #N` onto the pull request before `lint / pull request`, so agents that cannot PATCH milestones still pass D206.
- The sticky migrate-plan comment matches the marker and the bot author, so another author's marked comment is not edited (B-22, D295).
- `okm driver test` drops leftover `okm_*` tables after each wire and error case, refuses Bun below `1.4.0`, and never reports an unrun case as `pass` (B-05, B-06, B-42, D295).
- `okmodel/testing` factories and `isolation()` work under `compositeTenancy()`; concurrent creates no longer false-positive as a factory cycle; matviews are refreshed in `isolation()` and documented otherwise (B-32, B-28, B-34, D295).
- The Bun.sql kill-storm test (B-03) retries post-storm scoped reads on `unavailable`/closed (bounded) so a dying reserved handle after the storm does not fail CI, without relaxing storm `short`/`leaks`/`readOnly`/`nested` asserts.
- `okm push` plans from the live catalog and applies each change under a fresh `push-<n>` id, so a second push is no longer skipped (B-29, D289).
- When the schema hash moves with no DDL (an external table the dependent already verified), `okm push` and `okm migrate apply` re-stamp `okm_meta` instead of leaving `connect()` on OKM1520 (B-21, D289).
- `okm migrate check` keeps a trigger's function in the logical namespace, so schemas with `timestamps({ enforce: "trigger" })` or hand-written triggers no longer fail OKM1020 (B-24, D289).
- `okm check` and `okm push` reprint domain checks on the connected server before planning, so a non-canonical author check is not permanent live drift (B-37, D289).
- The guide's `roles` block applies as a superuser and as a `CREATEROLE` schema owner: managed roles are created before `SET ROLE`, schema ownership is transferred when possible, and a failed role unit stays re-runnable with a clear privilege error. On Postgres 15, apply grants itself membership after `CREATE ROLE` (which leaves none); on Postgres 16+ it grants `WITH SET TRUE` (B-30, D293).
- Migrate strips the `pgbouncer` query parameter before the URL becomes a startup parameter; other pooler hints are not interpreted (B-25, D293). Provider-specific role-admin checks (RDS, Cloud SQL, Supabase) follow in M-4.
- The pooler pid probe uses eight reads on the apply session (OKM1854 when the backend pid changes). Warm-and-hold for LIFO PgBouncer is kept out of apply/seed so single-connection targets do not hang; URL heuristics still refuse typical pooler hosts and ports (B-41, D293).
- The type-change recipe's temporary `IS NOT NULL` validate is no longer OKM1531 (B-36, D289).
- An unknown CLI flag is an error; `okm <command> --help` lists that command's flags (B-26, D289).
- Backfill progress prints a 1-based step index (B-27, D289).
- `okm pull` and `okm import drizzle` write foreign keys with the exported table binding, keep file stems unique on case-insensitive volumes, and never write a Windows-reserved stem (`con`, `aux`, `nul`, `com1`, …). A column `__proto__` is a computed key. Composite primary-key columns stay not null on Drizzle import. Missing `oxfmt` prints a notice and still writes the report. `okm ext scaffold` includes composite types (B-14 to B-19, B-38, D290).

#### docs

- Tree, testing, driver-test, and Action docs cover cycle refusal, composite factories, minimum Bun, cleanup, and sticky-comment author matching (D295).
- Known limits record that Bun.sql does not park reserved handles, that a post-commit reset failure does not fail the call, and that a send-without-result is OKM1401 with no `afterCommit` (D288).
- `okm push` docs say it applies the live schema diff as `push-<n>`, and known-limits cover external re-stamp and domain-check sealing (D289).
- Sensitive docs cover redaction in logs, errors, `cause`, and spans; writes docs cover unknown keys (D291).
- Queries and the error reference document OKM1126 when a finished statement exceeds 65,535 parameters (D292).
- Guide roles privileges, production.md `--target` / status / check behavior, and known-limits pooler notes (DM-2, DM-3, D293).
- Known limits, README, guide, spec, and handbook pages match the code after the 0.9.1 fixes: Temporal polyfill on Node 22/24, `okm dev`, `okmodel/safety`, redaction, untyped `raw` and raw projection (B-07, B-08), minimum Bun, `okmodel.config.ts`, `listen` as a driver capability only, catalog export vs `describe`, backfill step numbering, and a Not tested section (DM-1 to DM-12, D296).

## v0.9.0 — 2026-10-16

### ✨ Added

#### dialects

- `okmodel/pg/unaccent`, `hstore`, `ltree`, `btree_gist`, `btree_gin`, `fuzzystrmatch`, and `pgcrypto` are generated extension packs. A feature the declared version does not include fails with OKM1812 and names `minPostgres`. `vector` is not in this version (D281).

#### tooling

- `describe(schema)` and `buildCatalog(description)` on `okmodel/migrate` return the catalog as JSON. The logical identity stays `public` when the catalog is placed. Reading the JSON back keeps the catalog hash (D284).
- `okm import drizzle <path>` writes table files from a Drizzle schema using the project's own `drizzle-orm` and the same emitter as `okm pull`. It needs no database. An existing file is OKM1855. A missing `drizzle-orm` is OKM1856. Composite foreign keys, `relations()`, and custom types are listed as not imported (D280).
- The GitHub Action `.github/actions/migrate` posts one sticky pull-request comment from `okm migrate plan --json`: the strictest class, each step's class and lock, row estimates, and lint codes. Preview applies a database the caller created and never creates or drops one (D279).
- `okm pull` reads a database and writes one table file per table plus the schema file. It is read-only, including on a protected target, and an existing file is OKM1855. Functions, triggers, views, policies, roles, and grants are listed under `not pulled yet` (D275).
- `okm migrate check` warns OKM1552 when a domain check or a `LANGUAGE sql` function body reprints, and OKM1538 warns only when the type change rewrites the heap (D276).
- `external(table)` marks a table another catalog owns. `okm catalog export` writes a snapshot whose `catalogHash` is separate from its logical identity. `defineConfig({ namespace, external })` places the catalog and verifies those snapshots. Two catalogs on one database keep separate history. A foreign key into another database is OKM1842 (D277).
- `okm pull` writes functions, triggers, views, and materialized views. A view is SQL with its columns. Views and `BEGIN ATOMIC` bodies take `dependsOn` from `pg_depend`. A plpgsql or SQL-string body gets lexical `dependsOn` candidates. A scratch replay with `check_function_bodies` on marks each function verified or candidate-only (D278).
- `okm ext scaffold <name>` prints a starting `extension()` definition from the connected catalog. `--out` writes that file and never overwrites. It is read-only, including on a protected target (D281).
- `okm ext test <file>` checks declared types, operators, functions, and index methods against the server. A wrong signature exits non-zero with the mismatch listed. A version the server does not meet is OKM1812. It is read-only, including on a protected target (D281).

#### docs

- A type change that rewrites the heap stays OKM1538, a warning with no automatic safe form. The documented recipe adds the new column, backfills it, dual-writes, switches reads, then drops the old column, each as its own migration (D285).

### 🐛 Fixed

- `btreeGin().gin` uses the `int4_ops` operator class that `btree_gin` creates.
- A `BEGIN ATOMIC` reprint is matched by the function name and its identity arguments, so two overloads do not share a body. A name that appears once is that row, so a typmod or an array is still reprinted. `orderBy` on a function call and computed fields stay after M2 (D282).
- The release smoke keeps asking npm while a published version is still processing: 31 times, 30 seconds apart, with `bun add --no-cache`. The job timeout is 45 minutes.
- `connect()` reads `okm_meta` and `okm_history` from the namespace `defineConfig` placed, so a second catalog's hash is checked at startup. `public` keeps the same query. A missing table still skips the check (D283).

### ♻️ Changed

- The execution plan schedules the 0.9 Tooling train as P110 through P119.
- 0.9.0 is the M2 gate. No gate or ceiling moved. `vector`, tool 5, `orderBy` on a function call, and computed fields stay deferred (D286).

## v0.8.0 — 2026-10-16

### ✨ Added

#### dialects

- `fragment` composes SQL in `where` and in `select` on `find` or `one`. A value is a parameter. `ident` names the field, the same name `where` uses, and a hidden field is refused. The tenant predicate stays (D266).
- `raw` and `explain` run typed SQL from a table handle. The row class names the columns. `"read"` or `"write"` is required. A scoped tenant read keeps the tenant predicate outside the fragment. A raw write on that table is OKM1702 and sends nothing. `explain` returns the plan outside production and sends nothing when `NODE_ENV` is `production` (D268).
- The value `fn()` returns is callable. `slugify(ident("title"))` is a `where` operand. `.as("slug")` names a `select` entry: a numeric return is a number, and any other return is text. `orderBy` does not accept the call. `view(name, (q) => q.from(table))` selects that table. A column list projects those fields. `materializedView()` stays SQL plus declared columns (D271).

#### adapters

- `okmodel/pg/neon` connects with `@neondatabase/serverless`. `websocket` is a pool and `tx()` works on a direct connection. `http` sends one request per statement, and `batch()` is the atomic call. `tx()` on HTTP is OKM1111. A positive timeout is refused. A transaction-mode pooler does not promise session state. With one small compute it reused a backend, so a custom `SET` was still visible on a second connection (D269).

#### runtime

- `insert({ id }, { allow: ["id"] })` writes a supplied id on a client-generator primary key. An omitted id in the same list is still generated. Without `allow`, a supplied id is OKM1190. A database default stays OKM1190 when `allow` names it. On a list, the type opens `id` only when `allow` is exactly `["id"]` (D272).
- `okmodel/otel` turns `hookm`, `onRoute`, and `inspect()` into OpenTelemetry `db.*` spans. You pass the tracer. Statement text stays off unless `statement: true`. Parameters and a tenant id are not recorded. An error span records the error name and an OKM code, and leaves out the message and the stack (D267).
- On a topology client, `inspect().routing.reason` matches `onRoute`. The preview does not call `onRoute` and does not move the selector. A string or a pool stays synchronous `single-endpoint` (D268).
- `connect` from `okmodel/pg/neon` returns a promise for a string, a pool, and a topology. Writes go to the primary. A replica can lag, and `route: "replica"` stays on that replica (D269).

#### tooling

- `okm driver test <driver>` runs the driver, error, and transaction suites and prints each case as pass, fail, or unsupported, with the capability that explains an unsupported case.
- `okm driver test neon` runs those suites. COMMIT loss is unsupported (`no socket to cut`). The Neon connect gate is 42,000 minified and 14,500 gzip (D269).
- A Windows job runs the audit checklist from the packed tarball. It is not a required check. A step that needs a TCP Postgres URL is skipped.
- The repository `.gitattributes` keeps migration SQL, catalog JSON, and `.okm` files LF on checkout (D237).

#### docs

- Offline-first constraints R1–R7 are recorded for the 0.8 train. They do not start a phase. P100 audits PostgreSQL and writes a report (D265).
- The P100 audit records what PostgreSQL already proves for R1–R7, and the gaps later phases still have to decide. No API change.
- The 0.8 type and byte budget is recorded (P101). No gate or ceiling moves. Ali approves it before P102.
- The drivers page covers Neon: WebSocket and HTTP, the pooler, a cold start, and replica lag (D269).
- The P108 study measures four inline-relation shapes. An opt-in entry types `as` and `has` without moving an existing ceiling. The default-path harvest and a loose `references()` store do not fit. No gate moves.
- Inline relations do not ship in 0.8. `relations` on the table remains how an include is named (D270).
- postgres.js and node-postgres results on Neon primary and primary-pool endpoints are recorded. A cause that was not established stays unclassified (D269).
- The OKE Windows audit records 32 surfaces: 27 work, 2 probably work, none fail, and 3 are unknown (#219).

### ♻️ Changed

- The spec status names the 0.8.0 release. Decisions run through D274.

### 🐛 Fixed

- `okmodel/pg/bun` typechecks without `bun-types`. The adapter declarations name the Bun.sql slice they use, so a consumer does not resolve the `bun` module.
- `okm migrate check` and `okm check` reprint a `BEGIN ATOMIC` body before they compare it. An argument qualifier Postgres prints, such as `by_id.n`, is not OKM1547 (D273).
- A raw read renumbers every `$n` marker in a multi-parameter tenant predicate once. Nine user parameters and `$1`, `$2` stay `$10`, `$11`.
- The bundle check leaves `@neondatabase/serverless` external, the same way it leaves `postgres`, `pg`, and PGlite external (D269).
- `okm check` matches a table file stem without case, so `Tasks.ts` with `import { tasks } from "./tasks"` is not OKM1024.
- Packed `okm driver test` finds `dist/tooling/driver-run.js` when the command itself is in a shared chunk. That entry does not import the `bun` package, so Node can run `pglite`. `okm driver test bun` loads the Bun adapter from a chunk of the same build and passes the same pool config as the other drivers.
- The packed bun driver test builds its own runner, so a Postgres consistency shard does not need a prior `dist/` build.

## v0.7.0 — 2026-10-15

### ✨ Added

#### dialects

- `minPostgres: 17` sets the oldest Postgres major this schema runs on. The majors are 15, 16, 17, and 18. Omitted means 15. `requires: { postgres: ">=17" }` stores the same floor. The floor is not part of the catalog hash (D261).

#### runtime

- `bucket(column, unit, { tz, as })` groups an aggregate by a calendar or clock unit. A day or longer returns `Temporal.PlainDate`. On a `timestamptz`, a second, minute, or hour returns `Temporal.Instant`. Those three units are refused on a `date`. A NULL timestamp is one group: the result key is present and the value is null. `__proto__`, `constructor`, `toString`, and `hasOwnProperty` are refused as `as`, and so is an `as` that matches another bucket. There is still no `having`. Time-zone date helpers stay deferred (D247, D257).
- `update` with `lock: "skip"` and `limit` claims up to that many unlocked rows in one statement. A read still uses `lock: "update"` and `wait: "skip"` inside `tx()` (D249).
- `find({ search })` and `count({ search })` match a column built for search. A string is enough when the table has one. Rows come back closest first unless you pass `orderBy`. `page()` does not take `search`. A `language` that is not text is refused. An empty or malformed language name is OKM1122. A well-formed name is sent to the server (D250).
- `relevance(query, { match, language })` orders a search column by the match. `matches` takes the same options. `{ mode, config }` is not accepted (D250).
- A to-many `include` with `orderBy` and `limit` returns the first N related rows of each parent. The primary key breaks ties (D251).
- `rowNumber`, `rank`, `denseRank`, and `runningTotal` go in `select` on `find` or `one`. A running total is the column's type, or null. `page()` refuses a window when the call runs (D251).
- `descendants(id)` and `ancestors(id)` read the rows below or above a row in one statement. Pass `relation` when the self-relations use different columns. The fix lists the names. A row already on the path is not entered again. `ltree` is not required (D252).
- `sync(id, relation, ids)` sets a to-many relation to exactly those ids and reports the links it added and removed (D252).
- `versioned()` adds `version`. An update passes the version you read and the write bumps it. A stale write is a conflict and changes nothing. Leaving `version` out is refused, and so is `version` on a table that is not versioned (D254).
- `sortable(groupBy?)` adds `position` and `move(id, { before })` or `{ after }`. New rows go at the end of the group. A move is O(n) per group and rewrites every row in the group. Naming the group column in `set` is refused. `find` and `page` order by `position` when you omit `orderBy` (D254).
- `morph("commentable", ["tasks", "lists"])` includes the matching target, with the type set to that table's name, or null. `morphMany` is the reverse many. `morphTo` sets the type and the id together. Setting one without the other is OKM1121. A type outside the list is OKM1120 (D255).

#### docs

- The handbook documents those calls, including what each one refuses. Define is Schema, Connect, and Config. Start is Let's start and Basic Usage. Table is a group: one page per part of `table()`, from the key through the queries. Keys, Checks, Presets, and Reference rows are split into subsections.
- Traits shows `trait(name, { fields })`. `touch` seals those columns and sets them to `now()` on update. `methods` and `requires` stay OKM1061. Each built-in trait shows the call: insert for timestamps, `archive` and `restore` for archivable, `version` on update, and `move`.
- Defaults shows what insert does with each form. A literal and `.defaultSql()` are stored and applied when the field is omitted. A generator runs in the application and stays out of the catalog. `t.id()` and `t.identity()` are omitted from input. `.default(null)` follows `.nullable()`. A generated column is `stored`.
- Shape shows the value you pass. An array element cannot be null. A picklist CHECK is `column IN (...)`, and `{ check: false }` still rejects a value at encode. Adding an enum label in order plans `ALTER TYPE … ADD VALUE`. Removing or reordering a label replaces the type.
- Names: insert and `where` use the field name. `sqlName` is what the statement quotes, and casing does not rewrite a name you set. `renamedFrom` plans `RENAME`. A comment is checked and left off the catalog.
- Visibility splits the options. `.hidden()` leaves the column off the row. `filterable: true` opens `where` and `orderBy` at runtime. `.sensitive()` takes no argument and redacts logs, errors, and `inspect()` as `[redacted]`. `.guarded()` stays closed until `{ allow }`. A sealed field and a tenant key stay closed. A tenant key update is OKM1704.
- Validation splits the options, and each option has a sample. `v.trim()` and `v.lowercase()` take no argument and change the stored string. `v.email`, `v.min`, and `v.rule` take an issue key. A bare `onInsert()` or `onUpdate()` limits the rules that follow. Passing one rule limits that rule and leaves the rest of the list alone. `validation: true` keeps the schema's `onRead` and `style`. `false` turns the table off. `insert.validate` returns a frozen row. `insert.check` returns the issues. `pick` and `omit` choose the fields. `{ validate: false }` skips that call.
- References splits each action. The constraint is `{table}_{column}_fkey`. A new table adds it with `alter table`. A table that already exists adds it `not valid`, then validates it. `onDelete` and `onUpdate` take `cascade`, `no action`, `restrict`, `set default`, or `set null`, and both can be set together. `set null` needs a nullable column. On a tenant table, `set null` and `set default` are refused. Omitted `columns` uses a one-column primary key. One name selects another column, which has to be the primary key or a unique.
- Relations names the include. `one` and `many` take `field` when more than one foreign key matches. A to-many include needs `limit`. `has`, `none`, and `every` filter a relation. `manyThrough` takes `through`, `from`, and `to`. `morph` uses `${name}Type` and `${name}Id`. Include is `true`. `morphTo` sets both columns.
- Indexes take column handles in order. One column, a column order, and several indexes are separate calls. The name is `{table}_{columns}_idx` and follows a column or table `sqlName` and snake casing. A new table uses `create index`. A table that already exists uses `create index concurrently`, outside a transaction. `.unique()` can sit beside a plain index and does not create a unique constraint.
- Checks take a name key and `sql` text. The constraint is `{table}_{key}_check`. The key is not recased. A handle is inserted as its SQL name. A number is inserted as text. Quotes around a string stay in the template. A new table uses `alter table`. A table that already exists adds the check `not valid`, then validates it. A failed row is `Check violation` with kind `check`.
- `filters().parse` returns `{ where, orderBy }` for `find`. Each operator is its own section. A scalar is equality. Several operators become `and`. `in` and `inList` become `inList`. `sort` is ascending. A relation field becomes `has`, and a column of the same name wins. A simple request is one field and a sort. A complex request combines operators, a relation, and `sort`, then spreads into `find`. A hidden field is OKM1123 when `filters()` is called.
- `trait()` takes `fields`, `touch`, `sealed`, and `presets`. A touched field is sealed. Schema traits apply first. `omitDefaults` drops them and needs a reason. A repeated column is OKM1012. A simple trait adds one field. A complex trait adds a touched column, a sealed column, and a preset.
- Tenancy adds a guarded uuid. `for()` sets it. Input cannot. A unique includes the key unless `.unique({ global })`. `global("reason")` leaves the column off. `via()` follows up to three to-one relations and does not store the key. A global table cannot reference a tenant table.
- A preset is a `where` you call on the table. A field, an argument, a list, a bound, `or`, and two `where` calls are separate sections. A chain keeps the caller's `where` first. Update and delete still need their own `where`. Insert does not use the preset. A reserved name is OKM1040. A trait preset sees the trait's columns.
- Required rows are the `reference` option. They are rows the application expects, such as statuses. Apply inserts a missing key and does not update or delete. They are not a foreign key and not a migration insert.
- Queries add `page`, a grouped `aggregate`, a string `search`, both tree walks, a list `update`, and `inc`. A window `as` that clashes with a column is OKM1120. `page()` still reads `select` as field names.
- Each table option is its own subsection with a sample. `t.id()` shows `uuidv7`, `uuidv4`, a client generator, and `none`. A tenant unique leaves the key out with `{ global: "reason" }`. `has`, `none`, and `every` each filter a relation. `onConflict` is `"ignore"`, `{ on, update }`, or `{ on, return: true }`.
- Schema is a group under Define. Each option is a page: Tables, Casing, Codecs, Row types, Id default, Minimum Postgres, Traits, Tenancy, Validation, Extensions, Functions, Triggers, and Views. `/docs/define/schema` is the overview. `/docs/define/schema/requires` redirects to Minimum Postgres.
- Tables is the list `schema()` compiles. A reference names a table in that list, earlier or later. The same name twice, two names that emit one type, or one SQL name twice is OKM1023. A missing name is OKM1020. Swapping the list does not change the catalog hash.
- Casing `"snake"` rewrites a camelCase table or column. `publishedAt` is `published_at`. `userID` is `user_i_d`. `sqlName` and `renamedFrom` stay as written. Any other value is `schema() casing … must be snake.`
- Codecs choose the TypeScript value of `t.bigint()`, `t.identity()`, and `t.numeric()`. The SQL type stays. `"string"` is a decimal string. `"number"` is a safe integer for bigint and can lose digits on numeric. `"bigint"` is a JavaScript bigint. A schema codec other than `"string"` needs the same `as` on every column of that type. Timestamps stay `"temporal"`.
- Row types store `"emitted"` or `"inferred"`. Omitting the field is `"emitted"`. Queries still infer from `schema()`. `okm build` writes `.okm/types.d.ts` for either value. `notes` becomes `Notes`, `NotesInsert`, and `NotesUpdate`. A `t.jsonb<T>()` argument is copied from the schema source. Any other value is `schema() types … must be emitted or inferred.`
- Id default replaces a bare `t.id()`. Omitted and `"uuidv4"` store `gen_random_uuid()`. `"uuidv7"` stores `uuidv7()` and needs Postgres 18. A client generator is filled on insert and stays out of the catalog. `okid()` is `text` with collation `C`. A column `default` wins. `"none"` is that column option. A Postgres floor below 18 on `uuidv7()` is OKM1812.
- Minimum Postgres is `minPostgres`, a major from 15 through 18. Omitted means 15. `requires: { postgres: ">=17" }` stores the same floor and is deprecated. A bare `t.id()` stores `gen_random_uuid()`. An explicit `uuidv7()` on a floor below 18 is OKM1812. A server below the floor is OKM1802.
- Traits is a list applied before a table's own traits. An omitted list and `[]` add nothing. `omitDefaults` drops the schema list and needs a reason. A repeated column is OKM1012. `timestamps({ enforce: "trigger" })` adds `okm_touch_<column>` and a before-update trigger.
- Tenancy is `columnTenancy()`, `compositeTenancy()`, or `rlsTenancy()`. Omitted, a table that sets tenancy is OKM1060. Each key is a guarded uuid filled by `for()`. `rlsTenancy` keeps the column predicate and refuses the owner, a superuser, and `BYPASSRLS` (OKM1707).
- Validation is stored as given. `schema()` does not run the rules. Omitted and `false` are off. `true` and an object are on. `style` is `inline` or `section`. A field in both places is OKM1030. A write without `okmodel/validate` is OKM1201.
- Extensions is a list of `citext()`, `pgTrgm()`, or `extension("name")`. The record is contributed when the catalog is read. An omitted `citext` column is OKM1020. A list that names another extension is OKM1810. The same name twice is OKM1813. An exact version is written. A `>=` floor is stored and is not written.
- Functions is a list of `fn()`. plpgsql needs `dependsOn` (OKM1824). `security: "definer"` needs `searchPath` (OKM1823). `LANGUAGE sql` that begins with `BEGIN ATOMIC` can omit `dependsOn`. Volatility defaults to `volatile`. Security defaults to `invoker`.
- Triggers is a list of `trigger()`. Identity is the table plus the name. The function must already be in the catalog (OKM1020). `updateOf` is SQL column names and needs an update event at level row. Events are stored as insert, update, delete, truncate.
- Views is a list of `view()` and `materializedView()`. Output columns are text. A tenant view that hides the key is OKM1820. `refresh: "concurrently"` needs a unique index (OKM1822). Creation is `WITH NO DATA`. `db.views.name.refresh()` refreshes a materialized view.
- The Table sidebar leads with columns, keys, defaults, references, relations, and queries. Names, visibility, checks, and required rows come last.
- Docs pages drop the breadcrumb. Copy page sits on the title row and opens Markdown and chat actions. A code block focuses the line the paragraph names.
- Connect is a group under Define: Drivers, Target, Topology, Check, Session, Errors, Generators, and Observers. `/docs/define/connect` is the overview, including `close()`. Session is the pool size, prepare mode, TLS, search path, and deadlines. Check includes the catalog artifact and `requireMeta`.
- Define Config is one page per `defineConfig` option. `/docs/define/config` is the overview.
- The handbook adds Reference and AI Resources. Reference is CLI, Errors, OKID, and Environment Variables. AI Resources is MCP, Skills, and LLM. Retired `/docs/reference/known-limits` and `/docs/reference/linter` still redirect to the docs home.
- The site tells agents where to read. Every response links `/llms.txt`, the sitemap, and `/.well-known/agent-skills/index.json`. A handbook URL also links its markdown page. `robots.txt` allows search, live AI input, and training. The published skill is `okmodel`. A browser with WebMCP gets `search_docs`, `get_page`, and `list_pages`.
- The home page is a hero over one stage with twenty-one real examples in three groups. Migrate shows eight schema edits (add a column, require a value, add a unique key, add a foreign key, add an index, rename a column, add a picklist, drop a table), each with the `schema.ts` diff, the planned migration with class and lock, the lint findings, and the type change. Model shows six (timestamps, soft delete, enum, view, a tenant column, row-level security). Query shows seven calls (a relation include, a cursor page, full-text search, an aggregate, a tenant-scoped read, archived rows, a hidden column), each with the SQL it plans, the rows it returns, and the rules `inspect()` lists. Everything is real output, from `okm generate` and from the client on PGlite, regenerated by `site/scripts/hero-derived.ts`, and a test fails when the checked-in output drifts. Previous and next arrows, a counter, and a progress line walk the examples, the stage has a maximum height and each side scrolls when its content is taller, and the prism behind the copy takes the tint of the shown one.
- Extensions, functions, triggers, and traits each end with Create your own. A name outside `citext()` and `pgTrgm()` is `extension(name)`. A function is `fn()`. A trigger is `trigger()`. A schema trait is `trait(name, { fields })` on the schema list.

### 💥 Breaking Changes

- `matches` takes `{ match, language }`. `match` is `natural` (the default), `all-words`, `phrase`, or `advanced`. `{ mode, config }` is not accepted (D250).

### 🔥 Removed

- Safety, Drivers, and Known limits are no longer their own pages. The reference pages are not published. `/docs/known-limits` redirects to the docs home.
- Queries is no longer its own page. `/docs/start/queries` redirects to the Queries page under Table. Table is no longer one page. `/docs/define/table` is the overview, and each section is its own page.
- Handbook pages no longer end with a Next link.

### 🐛 Fixed

#### runtime

- `insert` with `onConflict: { on, return: true }` returns the existing row when another transaction inserts it first, and does not change that row (D246).
- An update list of two different timestamps, dates, or byte values is not the same target (D246).
- `update` with `lock: "skip"` matches the physical row by `tableoid` and `ctid`, so a claim does not change another partition or an inheritance child that shares the `ctid`. A path-parent update uses the same pair (D249).
- Concurrent inserts into one `sortable()` group no longer pick the same `position`. The advisory lock is its own statement, and the max is read after that lock is held (D254).
- `bucket()` refuses `as: "__proto__"`, `constructor`, `toString`, and `hasOwnProperty` before it writes the row (D257).
- `rowNumber`, `rank`, `denseRank`, and `runningTotal` refuse `__proto__`, `constructor`, `toString`, and `hasOwnProperty` as the result name. The error is OKM1120, names the key, and is raised before any SQL (D258).
- `find` and `count` with an explicit `search: undefined` are OKM1120, the same as `""` and `null`. A call that omits `search` is unchanged (D259).
- `bucket()`, `rowNumber`, `rank`, `denseRank`, and `runningTotal` refuse the rest of the `Object.prototype` names, and `then`, as the result key. The error is the same OKM1120 sentence (D259).
- `sync` on a tree-shaped `many` refuses an id list that contains the parent's own id and writes nothing. The message says "tree". `manyThrough`, including a row that links to itself, is accepted. Other relations are unchanged (D259).
- A malformed advanced search is OKM1120 and names the search input. A missing text search configuration is OKM1122, including `public.english`. Other syntax errors stay `driver` (D260).
- `morphTo` with a null name, a null type, or an id that is not a non-empty string is OKM1120. An empty string name or type stays OKM1020 (D260).
- Updating a tree parent to the row's own id is OKM1120 when `where` is the primary key. A filter that is not the key is not checked (D260).
- `update` with `limit` and `returning: true` returns the updated rows and honors `select`. Without it the result stays `{ count }` (D260).
- `update` with `{ allow, returning: true }` is typed as the updated rows, and that is what the call returns.
- `delete` with `{ returning: true }` is OKM1120 and deletes nothing. The option type does not accept `true`. Pass the field names, or omit `returning` for `{ count }`.
- An include `select` that names a hidden column is OKM1120. A default include still omits the column (D260).

#### dialects

- A `42601` whose message names `tsquery`, or whose statement is a search predicate (`to_tsquery`), is OKM1120. An unescaped backslash is included. Other syntax errors stay `driver` (D263).

#### adapters

- A server error whose text contains `CONNECT` is no longer treated as a lost connection. Classification uses the driver `code` and SQLSTATE (`08` and `57P01`–`57P03`) only. A live session is rolled back and released. A session that is gone is released without a rollback (D244).
- On PGlite, a JS number, bigint, or boolean bound to a column is sent as wire text. A parameter protocol error (`08P01`) is kind `driver`. A closed connection stays `unavailable` (D259).
- Bun.sql drops a pooled connection on a closed signal or `57P01` before the next statement uses it. A read that failed because that connection was already dead is tried once on a new connection. A write, a lock, or a statement inside a transaction is not retried (D260).
- Bun.sql rejects a wire integer outside the signed int8 range as kind `invalid`, including an id of 2^64. A numeric value written as that integer is refused too (D260).
- PGlite `connect(pool)` then `close()` marks that client closed. Later calls are `unavailable`. The pool stays open (D260).
- A reserved Bun.sql handle whose backend was killed fails the next statement with `unavailable` (SQLSTATE `08006`, retryable) after the pool drains the closed socket. A scoped read does not come back empty (D263).
- On postgres.js, a wait with no call deadline is rejected when every slot in its pool has closed, or when the reserved connection it uses closes. A queued `reserve` is started again after a close, because the driver drops that `sql.reserve()` without settling. A wait that already has a deadline is not on the close hook (D263).
- The timestamp conformance statements set the session time zone to UTC, so the wire text does not depend on the server time zone.

#### tooling

- `okm migrate check` does not open a second connection to drop the scratch schema when the replay rolls back (D245).
- The replica probe test has a 15 second budget, so a loaded CI runner no longer fails it on the default 5 second limit.
- `bun run attw` runs `node_modules/.bin/attw` from the repository root and fails with a clear error when that binary is missing.
- `bun run pack-tracked` packs the tarball and fails when a file in it, other than `dist/`, is not tracked by git. `bun run check` runs it. The release publish job runs it with `--release`, which also fails when the worktree is dirty.
- The docs site hero and theme control use inline SVG icons again so the client shell does not import `lucide-react`.
- Streaming replication waits poll for 45 seconds before `routing.auto` fails on a slow catch-up.
- The postgres.js adapter incremental gate is 16,000 minified bytes. The room is the close rule (D263).

#### docs

- The docs site favicon is the OKM mark: a white letter on a dark rounded square. It cycles O, K, then M on its own icon link, so opening a page does not rewrite the static icon.
- The favicon morph keeps the letter visible. The paths sit in the same box as the OKEngine mark, so the blur does not wipe the tile.
- The Schema page lists extensions as `citext()`, `pgTrgm()`, or `extension("name")`. Config states each option once.
- Text search: `natural` combines unquoted words with AND. `advanced` is raw `to_tsquery`. A syntax error in that query is OKM1120 and names the search input. A missing text search configuration is OKM1122. An empty or malformed name is still OKM1122 when the statement is built (D259, D260).
- A claim returns `{ count }` unless `returning: true`, which returns the updated rows, including when `{ allow }` names a guarded field. `delete` does not accept `{ returning: true }` (OKM1120, and the row stays). The handbook sets a `claimedBy` token, then `find`s by that token (D259, D260).
- PGlite is a pool of one. A statement issued while a `tx()` is open waits until it ends, unless `timeouts.acquire` is set (D259).
- A morph write can store another tenant's id. The include reads as the caller, so that target is null (D259).
- An include `select` that names a hidden column is OKM1120. A default include still omits it (D260).
- `okm migrate check` runs the statements it is given. Run it as a non-superuser (D259).
- The first call after a backend kill on an idle connection is `unavailable` and retryable. Bun.sql retries a client read once at transaction depth 0. postgres.js and node-postgres do not. A kill during a postgres.js connect can leave an unhandled rejection from the driver's type-catalog query (D263).
- A postgres.js wait with no call deadline is rejected on a close only when every slot in that pool has closed, or when the reserved connection it uses closes. A queued `sql.reserve()` is dropped by the driver without settling when a slot closes. okmodel starts it again. A wait that already has a deadline ends at that deadline (D263).
- Docs search answers `GET /api/search?query=` with the matching pages. An empty query and a query with no matches return an empty list. The static index stays on the server.
- A trigger that also fires on insert names `new` in `when`. Postgres rejects `old` on an insert event.
- `extension("hstore", { schema: "extensions" })` needs `create schema "extensions"` before apply. The column type is `extensions.hstore`, because that type is not on the search path.
- The traits insert is awaited. `await using` closes the client when the function returns, so a returned promise closed it before the row was written.
- The docs site reads the repository `package.json` by walking up to the manifest named `okmodel`. A Next output manifest with a trailing comma is not that file.

### ♻️ Changed

#### dialects

- A `uuidv7()` default on a floor below 18 is OKM1812 and names that major. A server below `minPostgres` is OKM1802. A server below 15 with no floor is OKM1803. The handbook page is Minimum Postgres (D261).
- A bare `t.id()` stores `gen_random_uuid()`, so it works on Postgres 15 to 18. `defaults: { id: "uuidv7" }` keeps the old database default. An explicit `uuidv7()` on a server below 18 is still OKM1812 and needs `minPostgres: 18`. An existing table whose default is `uuidv7()` plans `SET DEFAULT gen_random_uuid()` and does not rewrite the table (D262).

#### runtime

- `update` of a list refuses the same target twice (OKM1120). A target that matches nothing is not an error. An empty `set` is OKM1120. An empty list runs no statement (D246).
- `inc` is a number or bigint column. A text column is OKM1124. A list that sets one field with `inc` in one row and a plain value in another is OKM1120. A null number stays null (D249).
- `.stream()` yields rows in keyset batches on every driver, including PGlite. The default batch is 1000. `limit` is the total. A table with no primary key, `one()`, `count()`, `exists()`, `search`, and a window are refused. A positive `timeout` is the budget for the whole stream, including on a driver that cannot cancel. A row committed while it runs can be seen or missed (D256).

#### adapters

- A closed pool reports SQLSTATE `08006` with the message `The pool is closed.`

#### tooling

- The size gates for the featureless app and the connect entries measure the static startup graph. Dynamic import targets are empty modules in that build (D248).
- The docs site has no sync step. `site/content/docs` is the handbook and is checked in. Each page carries its title and description in frontmatter, and each folder's `meta.json` sets the sidebar order. `site/handbook`, `scripts/sync-docs.ts`, and `lib/docs-map.ts` are removed. The site check now verifies that every page is listed in its `meta.json`.
- The docs site deploys to production only after a release is published. A push to `main` no longer updates the public site, so the site shows the published version.
- The docs site publishes when the workflow moves the `release` branch to the release commit. Vercel builds that branch. The workflow no longer calls the Vercel CLI, and the repository no longer needs `VERCEL_TOKEN`, `VERCEL_ORG_ID`, or `VERCEL_PROJECT_ID`.
- A release requires the commit that was QA'd. The tag must point at that commit, `package.json` there must match the tag, and the published provenance must record that same commit.

#### docs

- The docs site uses IBM Plex Sans.
- The site header shows the OKM wordmark. The home link is named OKModel.
- The header wordmark is one step smaller. The theme control uses the Lucide moon and sun.
- The home page hero reads "Edit your schema. Get a safe migration." with a pitch for the migration, lint, and types the stage shows. The package description is unchanged.
- Known limits record the lost-connection release path and that a sortable move is O(n) per group.
- The changelog page shows `## Unreleased` as next until the release.
- The published README is the short page: the logo, install, a schema, `okm push`, and basic usage. The full walkthrough is `docs/guide.md`. A README image has to be an absolute `https://` URL. The docs site is `https://okm.omqkhafi.dev`.
- The spec status names the 0.7.0 release. Decisions run through D264.

### ⚠️ Deprecated

- `requires: { postgres: ">=17" }` still sets the floor and is deprecated. Use `minPostgres` (D261).

## v0.6.0 — 2026-10-11

### 💥 Breaking Changes

- Generated unique and foreign-key names use every SQL column after `casing` and `sqlName`. A primary key stays `{table}_pkey`. A picklist check stays the SQL column. A named check keeps the author's name. Indexes are unchanged. A catalog with a multi-column unique or foreign key changes `catalogHash`. Upgrade with `okm migrate apply` once. The plan is `RENAME CONSTRAINT` and does not drop the object or the rows. A protected target needs `--allow-protected` on that invocation. `ALTER INDEX … RENAME` is `SHARE UPDATE EXCLUSIVE`. A database created before this spelling plans only those renames, and the next plan is empty. `connect()` on the old catalog is OKM1520 until apply. A violation through `connect()` still reasons the stored name key. The column-tenancy fixture hash is now `df7f8549fea5cde8e35a21e84541900abfe30fd605f4af0e7e98792f66aab32b`. The small tasks schema is `d029ad2cc216ec1b89062614a881d81841e7dbb1fc33602f9fd33203a1bc8461` (D234, supersedes the TypeScript-name formula in D223).
- `columnTenancy()` takes one key. A key list is `compositeTenancy()`. `tenancy: { via: "..." }` is not a strategy. Use `via()` from `okmodel/tenancy`. A handwritten object is rejected when the schema is built (D229, pre-v1).
- `filters({ allow })` accepts only the operators `parse` applies. `path`, `matches`, `similar`, `wordSimilar`, `or`, `and`, `none`, `every`, and the write operators are a type error (D233, pre-v1).

### ✨ Added

#### dialects

- `db.views.name.refresh()` runs `REFRESH MATERIALIZED VIEW` on a materialized view, with `CONCURRENTLY` when the view declares it. A plain view has no `refresh()` in its type. The statement is a write, and it is not tenant-scoped (D227).
- `filters().parse` applies `not`, `containedBy`, `overlaps`, `hasKey`, and `hasAnyKey`, and a `relations` allowlist becomes `has`. The allow type is `FilterOperator` (D233).

#### runtime

- `compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" })` isolates on every key together. `tenancy: via("project.organization")` isolates a table through up to three relations. `for()` takes every key. A column-only import does not load either factory (D228, D229).
- `rlsTenancy({ key: "tenantId", type: "uuid" })` adds PostgreSQL row-level security behind the column predicate. Tenant tables get forced policies, each scoped call sets `app.tenant` for that transaction, and a view over those tables is `security_invoker`. A superuser, a `BYPASSRLS` role, or the table owner is refused on the first scoped call (D231).

#### tooling

- `roles.reporting` is a read-only role: select on tables, views, and materialized views, usage on schemas, and default select on later tables. A hidden column stays out of that select unless `roles.columns` names it. The role is not `BYPASSRLS`. `roles.columns` grants select or update on named columns. `withOwner(table(...), "ignored" | "external")` keeps a table out of the plan. Apply grants the application role select on `okm_meta` and no other privilege there (D232).
- `isolation()` reads tenant views and materialized views after seeding the underlying tables. A global view is skipped and listed (D233).

#### docs

- The startup budget audit for train 0.6 records where the bytes in each gated graph go, the headroom under the current gates, and the measured cost of the smallest hook for each 0.6 feature. It does not move a gate (D218).
- The docs site in `site/` publishes the handbook from the repository markdown, with search, per-page markdown, and a changelog page. The home page links install, the first query, schema, and migrations.
- Learning pages for install, the first query, schema, queries, safety, migrations, and drivers are written in the site handbook. Repository docs stay under Reference. A public fence that names a shipped API is type-checked against the built package.

### ♻️ Changed

#### dialects

- The extra unique beside a tenant primary key keeps the stored name key `{primary fields}_{tenant field}`. Its SQL name is the column list (D234, supersedes the TypeScript spelling in D223).

#### adapters

- Bun.sql and PGlite throw OKM1120 (kind `invalid`, message `timeout`) when a positive `timeout` is passed. They do not cancel a statement that is already running. `timeout: 0` is still kind `timeout`. A `signal` on its own is unchanged (D224, D239).
- A `timeout` or `signal` still does not settle an in-flight statement on Bun.sql or PGlite. The fix grew Bun.sql by 108 / 39, so it was not shipped (D224).

#### runtime

- Inside `tx()`, `app.tenant` is set again when the statement's scope differs from the last one in that transaction. A rolled-back savepoint does not leave the transaction unscoped (D238).
- A where with no effective predicate is checked from the write and archive chunks. A read does not carry that walk. The runtime entry stays 5,288 / 2,026. The featureless app is 90,506 / 30,063 (D219).
- A hidden column named in `where` or `orderBy` is OKM1120. `hidden({ filterable: true })` allows those two clauses and still leaves the column out of the default row. `filters()` still refuses it (OKM1123). The catalog hash is unchanged. The featureless app is 90,721 / 30,154, under the 90,900 / 30,170 gate (D226).
- The hidden `where` and `orderBy` check was measured in three forms. The smallest reuses `fail()` and fits under the current gates: the featureless app would be 90,718 / 30,143 (D225).

#### tooling

- A pull request labelled `needs: postgres` runs the Postgres suite as four shards per version, each with its own database, and proves the pooler beside those shards. `gate / check` waits for the suite and the tarball. A skipped Postgres slice fails that gate while the label is present (D230).

#### docs

- The reporting role is not tenant-safe against its own SQL. It can set `app.unscoped` and read every tenant through the select policy. It still cannot write (D238).
- `okm seed` under `rlsTenancy` runs as the application role. The owner gets OKM1707. `isolation()` and `testing()` on PGlite or a superuser harness are the same error. The supported path is a non-superuser role on a real Postgres through `open({ url })` with `migrate: false` (D239).
- `UNIQUE (id, tenant_id)` stays beside `PRIMARY KEY (id, tenant_id)`. Two tenants can share an id. Composite foreign keys and `onConflict` target the unique. `archivable()` turns it into a partial unique index, which a primary key cannot be (D234, D239).
- Known limits put the Bun.sql and PGlite `timeout` refusal on the first screen. A populated materialized view is not RLS-protected (D239).
- The plan schedules M2 Depth as four trains: 0.6 Access (P80–P86), then 0.7 Query depth, 0.8 SQL lane, and 0.9 Tooling. Access is first. Each feature loads lazily, or the step stops with numbers. The OKE prototype starts after 0.6 (D217).
- Known limits name the driver reasons `undefined_table`, `undefined_column`, `tls`, `not_populated`, `no_unique_index`, and `not_owner`. The handbook covers composite, path, and row-level tenancy, the reporting role, and the constraint-name upgrade from 0.5.1. A production database that is behind the app is OKM1520 until `okm migrate apply`.
- The 0.6 gate remeasured the six startup graphs. Minified and gzip bytes match the previous sample, so the gates stay. The featureless app has 138 minified and 31 gzip left under 90,900 / 30,170. The same ten tables with column tenancy are 97,735 / 32,468 (D235).

### 🐛 Fixed

#### contracts

- `.okm/catalog.json` and `catalog.hash` are checked after a UTF-8 BOM is stripped and every carriage return is removed. An LF catalog keeps the hash `okm build` wrote (D237).
- A postgres.js connect that does not finish (`CONNECT_TIMEOUT`) is kind `unavailable`.

#### dialects

- `okm check` sees row-level security that was turned off. Introspection omits policies while `relrowsecurity` is false, so the plan enables and forces them again (D238).
- A column grant or revoke lowercases only the privilege keyword. `tenantId`, `Mixed Case`, a reserved word, and a snake_case column stay quoted byte for byte in `roles.reporting` and in `roles.columns` select and update (D241).
- `rlsTenancy` stores the policy text Postgres prints. A lowercase unreserved column stays bare, so a snake-case `tenant_id` catalog hash does not change. `tenantId`, `TenantId`, and a reserved word are double-quoted. Apply of a default-casing key no longer fails with `column "tenantid" does not exist`, and `okm check` reports no drift (D236).
- A materialized view no longer keeps the application role's table default privileges. The plan revokes `INSERT`, `UPDATE`, and `DELETE` after `SELECT`. The catalog stays select only (D236).
- A superuser passes the managed-role `CREATEROLE` preflight when `rolcreaterole` is false (D236).
- `refresh()` waits until it is awaited. `batch([view.refresh()])` is OKM1121 and runs no statement. An unawaited failure is not an unhandled rejection. The refresh sets `app.unscoped` on a reserved primary connection, so the owner sees rows under `FORCE ROW LEVEL SECURITY`. The application role is `not_owner`, and the error names the migration role. A plain view has no `refresh` at runtime. `refresh: "blocking"` and any other value is OKM1120 (D239).
- `okm build` keeps `t.jsonb<{ published?: boolean }>()` and `t.json<T>()` in `.okm/types.d.ts`. A bare `t.jsonb()` stays `jsonb<unknown>` (D215, D239).

#### adapters

- postgres.js does not `ref` or `unref` a socket that is not writable. A closed socket no longer stacks `connect` listeners, so Node does not print `MaxListenersExceededWarning`. A connect that does not finish rejects the statement.

#### runtime

- The first scoped statement on each endpoint checks the role and the policy expressions. OKM1707 names that endpoint. A policy changed to `using (true)` fails the check, and `isolation()` fails with it (D238).
- A policy that is missing, not forced, or not the one okm emits is OKM1708. The guard resolves the table with `to_regclass`, so a schema named after the connected role does not hide it. The check still runs once per endpoint and generation (D241).
- Statements of different scopes on one transaction connection run one at a time. Each sets its own `app.tenant` before the statement, so one scope cannot return the other's rows (D241).
- `tx({ timeout })` and `batch({ timeout })` on Bun.sql and PGlite are OKM1120, the same refusal as a per-call timeout. A `signal` is not refused (D241).
- postgres.js no longer crashes the process when the backend dies inside `tx()`, including while the transaction is idle between statements, inside a savepoint, or just before `COMMIT`. The pending statement and the transaction reject with `unavailable`, or OKM1401 when a `COMMIT` may have happened, and the next call still runs. A lost reserved connection is not written again, so the driver never schedules the null-socket `setImmediate` write, and the process `setImmediate` stays the one the application installed. A node-postgres or Bun.sql stream interrupted by a lost connection is `unavailable`. A postgres.js stream can still end a page early with no error (D242).
- A node-postgres idle client that the server closes no longer crashes the process. The pool drops that client and the next query opens a new one. A `LISTEN` connection that the server closes is the same: one error handler covers the pool and that client, the client is released, and a later query still runs. The connect entry measures 42,661 minified and 15,066 gzip. The gate stays 42,850 / 15,070.
- OKM1707 says `okm seed` under `rlsTenancy` runs as the application role. The owner gets this error (D239).
- A trailing backslash on the catalog directory is ignored, and a Windows stack frame still records `file.ts:line` (D237).
- `onConflict: { on: "title" }` on a tenant unique of (tenant key, title) updates that tenant's row. The conflict target includes the tenant key. Naming the tenant key is still OKM1104. Two tenants can keep the same title (D221).

#### tooling

- A hand-written step that disables row-level security, stops forcing it, drops a policy, widens one with `using (true)` or `with check (true)`, grants `BYPASSRLS`, or changes the owner of a tenant table is OKM1550. `okm migrate check` and apply refuse it unless the step has `-- okm-allow OKM1550: reason` (D238).
- OKM1550 also flags a create or alter policy on a tenant table that is not the emitted expression: `using (1=1)`, `using ((true))`, `using (true or false)`, `alter policy … to public using (1=1)`, and an extra permissive policy (D241).
- `okm migrate check` lints before it replays. The replay creates its scratch schema inside one transaction, sets the search path there, and always ends with `ROLLBACK`. It does not edit system catalogs or real ACLs. `COMMIT`, `ROLLBACK`, and other transaction control in a step is OKM1551. Apply accepts that step only with `-- okm-allow OKM1551: reason`. `VACUUM`, `CREATE DATABASE`, `DROP DATABASE`, and `ALTER SYSTEM` are skipped and named. A concurrent index runs without `CONCURRENTLY`. A plain owner passes check (D242).
- A step that kills its own backend during `okm migrate check` or `okm migrate apply` exits non-zero with `unavailable` or OKM1401. The process does not hang. Check drops the scratch schema, or the error names it when the drop cannot be confirmed.
- OKM1551 reads a dollar-quoted body only when the statement is `DO`. `CREATE FUNCTION` and `CREATE PROCEDURE` may contain `COMMIT` or `ROLLBACK`. Top-level transaction control and a `DO` body stay refused.
- Reprinting a view during `okm migrate check` runs as the login user. `SET ROLE` does not stay in effect for that schema, so a migration role can own `public` and the check still creates the reprint schema (D242).
- A path foreign key is planned after the unique it references. Table names no longer decide that order. Drops reverse it (D236).
- `okm generate` then apply accepts an index on a materialized view. The stored document depends on the view, not on a column, for one column or several, unique or not (D236).
- `GRANT USAGE ON SCHEMA` that does not land fails with OKM1825. The migration role has to own the schema (`ALTER SCHEMA … OWNER TO`). `okm migrate check` gives that role its scratch schema and replays the grant there (D236).
- `withOwner(..., "ignored" | "external")` is omitted from generated SQL and from provisioning. `okm check` still ignores both (D236).
- A CRLF or lone-CR migration file is read as LF. Apply, `okm migrate check`, the linter, and `okm migrate status` see the same steps. A non-empty file with no steps and no `-- no steps` line fails instead of printing `nothing to apply`. A hand-written `truncate` is OKM1542 in LF and in CRLF (D237).
- A UTF-8 BOM is stripped from migration SQL. UTF-16 is refused. The kind stays `invalid` (D237).
- `schema`, `tables`, `migrations`, `out`, and a seed path resolve from the project directory. An absolute path and a `..` path both work (D237).
- `okm generate init` writes `.gitattributes` so migration SQL, catalog JSON, and `.okm/` stay LF. An existing `.gitattributes` is left as it is (D237).
- `okm` on Node older than 22.18 stops and names `bun --bun okm`. `engines.node` is `>=22.18` (D237).
- `okm migrate check` keeps a constraint whose only difference is the stored name key. Postgres does not store that key, so a replay no longer drops and recreates it. The reference app migration `0004_sql_names` renames the constraints whose SQL names changed (D234).
- A `CREATE FUNCTION` or `CREATE PROCEDURE` with a SQL-standard `BEGIN ATOMIC` body stays one statement. Semicolons in the body do not split it, and the closing `END` is not OKM1551. A nested `CASE ... END` does not close the body. Top-level transaction control, a `DO` body, and `BEGIN ATOMIC` outside those statements stay refused.
- The Postgres workflow caches with `actions/cache` v5.1.0, which runs on Node.js 24.

#### docs

- Known limits and the migrations page describe a Windows checkout: CRLF, a BOM, resolved paths, a TCP URL, and case-sensitive file names (D237).
- `okm migrate check` should run as a non-superuser. A superuser replay can execute `COPY ... PROGRAM` and `lo_import`. `CREATEROLE` is not required for the replay.
- Known limits record the postgres.js stream gap: a lost connection can end a page early with no error, and a later `cursor.next()` on a dead socket can throw outside the promise. node-postgres or Bun.sql is the stream to use when failover matters. The 0.7 backlog reclaims adapter and featureless-app bytes before adding that loop (D242).
- The handbook names draft 26, and the opening size table is the current sample.
- Known limits and the drivers page no longer say postgres.js prints `MaxListenersExceededWarning` after a lost connection.

### 🔒 Security

- An update that sets a path column checks the new parent in that same statement. A parent in another tenant, a missing parent, or a parent deleted while the statement waits is OKM1705, and the row stays. `batch()` refuses that update before it runs. `tx()` is the verified form.
- `archivable()` on the table a path ends on is refused when the schema is built (OKM1705). The fix names that table. A path child can still be archived.

## v0.5.1 — 2026-10-08

### ♻️ Changed

- A pull request no longer runs the Postgres suite. The label `needs: postgres` runs the suite on 15 and 18 and the tarball on 18, in the same Actions run as the other checks. Adding that label without a push starts it on its own and does not cancel the run. `bun run verify` runs that suite on this machine. The release and the weekly run still cover 15 through 18 (D212).
- A pull request update is one Actions run. Checks are named `area / piece`, so each one reads `CI / area / piece`. Long test groups are split (`migrate` and `migrate pg`, `drivers` and `rows`, `schema`, `columns`, and `schema pg`, `tenancy`, `client`, and `client pg`, `package`, `contracts`, and `safety`). Node and Deno are `runtimes / portable`. Path labels and the pull request lint are jobs in that run. The required status is `gate / check` (D213).
- Running the Postgres suite with no database is loud. The preflight names the unreachable primary and how many files would skip, and `CI=true` fails instead of running. Each skipped Postgres test counts toward a final `N Postgres tests SKIPPED` line (QA-R2, D216).
- CI runs the date/time codecs on Node 22 and 24 with `temporal-polyfill` and on Node 26 natively, in a `temporal / node` job that joins the `gate / check` needs. The Postgres suite workflow proves the D215 pid probe refuses a transaction-mode pgbouncer with OKM1854 on every suite run (QA-R3, D216).
- `bun run type-cost` measures a 250-table inferred schema beside the other probes and fails above measured +20% (21,180 instantiations). Check time is reported, not gated (QA-R4, D216).

### 🐛 Fixed

#### runtime

- `update`, `delete`, `archive`, and `restore` now refuse a where with no effective predicate, including undefined values (QA-C1, QA-H2). A field value is a leaf. `eq` keeps a timestamp, a date, bytes, or a jsonb object in the filter. A bare object stays OKM1121 (D125, D210).
- An `or()` branch with no effective predicate is now refused, in reads and in writes (QA-H1). `or([])` still matches nothing.
- `or()` with a non-array or with more than one argument is now refused (QA-M4).
- An unknown key on `update`, and `tx` with the function before the options, are now refused (QA-M2).
- A bad option on `find`, `one`, and `count` now rejects the query, so `safe` and `catch` see OKM1120 (QA-M11). `page` and `aggregate` already did.
- A read on a replica that refuses or drops the connection falls back to the primary on postgres.js, node-postgres, and Bun.sql. `onRoute` reports `fallback:unhealthy`. A driver error with an empty message now has text (QA-M1, D214).
- Closing a client before it connects no longer leaves an unhandled rejection. `connected` rejects with an `unavailable` error that says the client was closed first (QA-M5, D214).
- OKM1104 lists each accepted constraint once and does not name the tenant key, which every unique includes (QA-L11, D214).
- OKM1200 reads `Validation failed: <field> <reason>` and names the first failing field (QA-L12, D214).

#### dialects

- Compiled SQL for a tenant table keeps the tenant predicate on every table alias, including a where that compares an object through `eq` (QA-S4).
- A missing table or column maps to `undefined_table` or `undefined_column`, with a fix that names `okm migrate apply` and `okm migrate status`. Calls that share one caller signal now share one abort listener instead of adding one each (QA-L8, D214).
- A TLS or certificate failure maps to `unavailable` with reason `tls` and a fix that names `sslmode` (QA-L9, D214).
- `filters().parse` no longer throws a TypeError on `constructor`, `__proto__`, `toString`, or `hasOwnProperty`. A key that is not allowlisted is OKM1123. Parse applies `eq`, `in`, `notIn`, `lt`, `lte`, `gt`, `gte`, `between`, `startsWith`, `endsWith`, `contains`, `like`, and `ilike`. An operator the allow type accepts and parse cannot apply is OKM1120 when `parse()` runs (QA-M9, D215).
- The shipped `Temporal` declaration is empty interfaces, so it merges with TypeScript's Temporal lib and with `temporal-polyfill` (QA-L2, D215).
- Emitted row types keep `jsonb<T>` and write an optional insert column as `x?: T` (QA-L3, D215).
- `fn({ searchPath })` is checked as a comma-separated list of identifiers when the function is built (QA-S3, D215).

#### tooling

- The commit-cut harness waits until the server has answered `COMMIT` before it drops the client. A fixed delay could reset the socket first, so the transaction rolled back while the caller still got `outcome_unknown`.
- A hand-written migration step is linted per statement. A leading comment, a second statement, a semicolon inside a comment, `DO` and `CALL`, and `ALTER COLUMN … TYPE` can now be refused (QA-H3). `-- okm-allow` on the step silences that code on every statement of the step.
- Port 6432 counts as a pooler. Apply, seed, and check refuse a backend pid that changes between two statements, with OKM1854, unless `--allow-pooler` is set (QA-M6, D215).
- `okm check` on a schema with `citext` and a view exits 0. The scratch search path includes the schemas that hold extension types, then restores the previous value (QA-M7, D215).
- `isolation()` uses a new tenant pair each run, asserts only on the row it inserted, deletes that row, and names a missing factory. It covers aggregate, page, batch, and stream when the client has them (QA-M8, D215).
- A CLI error prints `error <code>: <message>` and the fix, and exits 1. The stack is printed only with `--verbose` or `OKM_DEBUG=1` (QA-M10, D215).
- The published `package.json` no longer carries the `workspaces` field. The pack step strips it from the tarball only; the root keeps it, and the tarball smoke test asserts it (QA-R1, D216).
- Apply's `failed at step N` counts from 1, the same number the linter prints. Status still prints the stored index (QA-L5, D215).
- A renamed table's plan row estimate uses the old table's row count (QA-L6, D215).
- `okm`, `okm help`, `okm --help`, and `okm -h` print the commands and exit 0. `okm <command> --help` prints that command (QA-L7, D215).
- Apply refuses a database whose `standard_conforming_strings` is off (QA-S2, D215).

#### docs

- Temporal values keep microseconds. Showing one passes `fractionalSecondDigits`. The codecs do not warn (QA-L1, D215).
- `db.views` keys are camelCased. A materialized view is refreshed with `REFRESH MATERIALIZED VIEW` until a `refresh()` handle in 0.6 (QA-L10, D215).
- `lists_touch` is the trigger `timestamps({ enforce: "trigger" })` installs on a table named `lists`. `archivable()` installs no trigger (QA-L13, D215).
- Hidden columns in `where` and `orderBy` are unchanged. The options for 0.6 are recorded in D215 (QA-S1).
- `timeout` and `signal` on Bun.sql and PGlite do not settle a call whose statement is already running, and an outer-client call inside a PGlite `tx()` callback queues behind the transaction instead of throwing (QA-M3, D216). Neither driver can cancel an in-flight statement, and the client-side race did not fit the size cap, so both stay known limits. OKM1192 is reserved for the later refusal.
- Date and time columns need a `Temporal` global. Bun and Node 26 have it; Node 22 and 24 need the polyfill line before the columns are used (QA-D1, D216).
- The `okm` bin's shebang is node: `bunx okm` runs with Node, `bun --bun okm` selects the Bun runtime, and a `.ts` config needs Node 22.18 or newer (QA-D2, D216).
- The update/delete rule names its codes: no effective predicate, including undefined values, is OKM1102, and an empty `or()` branch is OKM1121 (QA-D3, D216).
- The linter page states the statement split, comment handling, and the `DO` and `CALL` rule (QA-D4, D216).
- Circuits start closed, so the first read goes to a replica without waiting for a probe (QA-D5, D216).
- Known limits records the M3 outcome, sub-microsecond rounding on write, the PGlite outer-client queue rule, and the thirteen `filters().parse` operators (QA-D6, D216).
- Production states the pooler refusal: the refused hosts and ports, the pid probe, and `--allow-pooler` (QA-D7, D216).
- The views section shows the camelCase handle and the `REFRESH MATERIALIZED VIEW` refresh (QA-D8, D216).
- Catalog identity and constraint names wait for 0.6, with the rename design (QA-L4).

## v0.5.0 — 2026-10-07

### ✨ Added

#### runtime

- `connect({ primary, replicas })` opens one pool per endpoint and probes each replica. A string or a pool is unchanged and does not load that code (D201).
- Reads on a topology go to an eligible replica. `route: "primary"` or `"replica"` forces a read. `db.using("primary" | "replica")` returns a client with no `close` and no `using`. `onRoute` reports the choice, and a throw from it is ignored. `routing.fallback` is `"primary"` or `"error"`. A required replica that is not eligible is OKM1843. An automatic read with `fallback: "error"` and no eligible replica is OKM1844. A write, transaction, or locking read on a replica scope is OKM1840. A string or pool client serves either `route` from its one endpoint and has no `using`. `inspect()` stays `single-endpoint`. Routing reasons in `inspect()` are the M2 dev inspector (D202).
- `routing.select` chooses the replica: `weighted` (the default, smooth weighted round-robin), `roundRobin`, `leastConnections`, `latencyAware`, or a function. A weight of 0 is OKM1120. A saturated replica is skipped on an automatic read. If every healthy replica is saturated, the read uses the primary (`fallback:saturated`) or OKM1844. `route: "replica"` still uses a saturated replica. A connection failure retries once with the same strategy (D203).
- `routing.consistency` is `"session"` (the default) or `"eventual"`. A committed write reads `pg_current_wal_insert_lsn()` before its promise resolves when replicas are configured. That is one extra round trip. Later reads use a replica that has replayed at least that far. The root, `for()`, `unscoped()`, `using()`, and `reserve()` share that watermark. A failed position read keeps automatic reads on the primary (`fallback:position-unknown`, or OKM1844) until the next successful read. A primary probe already in flight does not clear that state; only a probe started in the same unknown generation does. `route: "replica"` and `using("replica")` are OKM1843 while the position is unknown or no replica satisfies it. Healthy replicas that are behind report `fallback:behind` (D204).
- `routing.maxLag` accepts `"5s"`, `"500ms"`, `"2m"`, `"16MB"`, `"512KB"`, `"1GB"`, and `"4096B"`. A bare number or any other form is OKM1120. A caught-up replica has lag zero. A custom `select` receives that lag in bytes, or `null` when it is unknown (D204).

#### tooling

- A migrate target that carries `primary`, `replicas`, `weight`, or `pool` is OKM1845. The command does not resolve that URL.
- Issues and pull requests follow one GitHub standard: one `type:` label, at least one `area:` label, a `type(scope):` title, and a milestone. A check on the pull request adds the `area:` labels from changed paths, then enforces it. Dependabot opens grouped weekly `chore(deps)` updates, labelled, with no issue or milestone required (D206).

#### docs

- A reference app in `packages/reference-app` (private, not published): a multi-tenant project tracker on public entry points, with traits, archive, three generated migrations, a function, views, and the replica topology. CI runs it in the `postgres` and `tarball` jobs: use cases with query counts and `isolation()`, two preview databases at once from the snapshot, a rehearsal on a populated `TEMPLATE` clone, and read-your-write as the application role. `docs/example-app.md` describes it (D207).
- The README covers the 0.5 topology: `connect({ primary, replicas })`, automatic read routing, `route`, `db.using`, `routing.select`, consistency, `onRoute`, and OKM1840, OKM1843, OKM1844, OKM1845, and OKM1846, plus the reference app as the worked example. The session-watermark cost and the fallback rate under write load are recorded for a primary and two standbys (D209).

### ♻️ Changed

- An automatic read uses `routing.select` instead of the first healthy replica.
- The session wrote flag is gone. A read after a committed write follows the commit position.

### 🐛 Fixed

#### dialects

- View scratch verification creates the schema's functions before its views, so `okm check` passes for a view that calls a declared function (D208).
- `archivable()` writes the partial unique index predicate the way Postgres prints it, `(archived_at IS NULL)`, so a unique column on an archivable table no longer drifts after every apply. Stored catalogs change once (D208).
- A function grant names its argument types from `oidvectortypes`, so `EXECUTE` on a function with named arguments no longer drifts, and `okm doctor` and the apply preflight check that grant instead of skipping it (OKM1825) (D208).
- Grants and default privileges target the schema they are applied to. `okm migrate check --provision` with `roles` no longer grants on the target's own objects (D208).

#### runtime

- `db.views` is typed from `schema({ views })` on connected, scoped, and routed clients. Each field is the camel-cased column name, typed `string | null`. Types only (D208).
- Smooth weighted round-robin clears the current weight of a replica that did not take part in a pick. After that replica is eligible again, a heavier replica keeps the next read (D205).

#### tooling

- `okm migrate check` reads each scratch schema with that schema as the search path. A declared view and a function that takes a schema enum no longer fail with OKM1547 or OKM1020 (D208).
- `okm migrate check` with `roles` keeps default privileges in the scratch schema, so it passes and no longer writes them to the target's `public` (D208).
- Roles, grants, and default privileges are left out of the stored catalog hash and the `.okm` artifact. `connect()` after an apply with `roles` no longer fails with OKM1520 when `catalogDir` is not passed. `okm check` still verifies them. A catalog without roles hashes as before (D208).
- `okm migrate apply` moves a hash stored before D208 to the new hash when it is exactly the old hash of a migration already applied, also when nothing is pending, and prints `restamped <migration id>`. A protected target needs `--allow-protected`. Any other hash is left as drift (D208).
- Upgrade, archivable with a unique column: after upgrading, `connect()` is OKM1520 and `okm check` is OKM1510 (`OKM1529 creates a unique index`). Run `okm generate archive_predicate`, add `-- okm-allow OKM1529: rebuilds the same index` above the `create unique index concurrently` line, then `okm migrate apply`. `okm migrate check` still reports OKM1547 at the migration that first created the index, as it did before; see known limits (D208).
- Upgrade, a database applied with `roles`: after upgrading, `connect()` is OKM1520 until `okm migrate apply` runs once (`--allow-protected` on a protected target). It prints `restamped <migration id>` (D208).
- `okm migrate apply` on several databases of one cluster at once no longer fails when they create the same managed role. Every apply but the first failed on `pg_authid_rolname_index` with a raw driver error. `CREATE ROLE` now ignores a role another session created first, in the step runner and in the snapshot install, and later `ALTER ROLE` steps still run (D207).
- `isolation()` no longer fails with OKM1120 on a schema with a tenant-scoped view. It checks tables only; a view that hides the tenant key is still OKM1820 in `okm check` (D207).

## v0.4.0 — 2026-10-06

### ✨ Added

#### runtime

- When the catalog hash differs, `connect()` reads `okm_history` and uses the stored class. Ahead by expand migrations succeeds. Ahead by a contract migration, or behind the app, is OKM1520. The message names the migration, and the fix says to apply it or change the deploy order. `requireMeta` is unchanged (D197).
- A `catalog.hash` file makes that mismatch load `.okm/catalog.json` instead of rebuilding the catalog from the schema. Concurrent connects in one process parse the file once. A missing file, or a hash that does not match, is OKM1027. Equal hashes still return without that read.

#### tooling

- `okm migrate plan` prints a `pg_class.reltuples` estimate on each lock line when a selected target is reachable: `about 4.2M rows`, `rows unknown (table not analyzed)`, or `new table`. A safe rewrite is labelled on that line. `ACCESS EXCLUSIVE` on more than one million estimated rows, outside a safe rewrite, prints a note and is not a lint finding. No target, or a target that cannot be reached, prints the lock alone. `okm generate` stays offline, and the estimate is not written to SQL, catalog files, or `okm_history` (D194).
- The migration linter flags a drop, a rename, a column type change, a required column with no default, a dropped default, a shorter length, and a new unique, check, or foreign key on an existing table as errors.
- On an existing table the planner emits the safe form: a concurrent index create and drop, a check or foreign key as `NOT VALID` then `VALIDATE`, `SET NOT NULL` through a validated check, a volatile default split into a batched fill, and a unique or primary key from a concurrent unique index (D193). A new table keeps the plain statements.
- A failed concurrent index leaves an invalid index. Resume drops it and rebuilds, and does not repeat a finished step.
- `okm generate` prints findings and still writes the file. `okm migrate plan` and `okm check` exit non-zero on an error finding. `okm migrate apply` lints migrations that are still pending on the target and refuses with OKM1510 before any DDL or data statement.
- An override is `-- okm-allow OKM15xx: reason` on the line above the statement. An empty reason, or a code the statement did not trigger, is OKM1510 and does not silence another code.
- A backfill step stays one idempotent `UPDATE` in the migration file, with `-- backfill table=… key=… batch=…`. Apply runs it outside the migration transaction, one commit per batch, and resumes from `okm_backfill`. A table with no primary key is OKM1546. `defineConfig({ backfill })` sets the batch size (1,000), the pause (none), and the statement timeout (30 seconds). A protected target still needs `--allow-protected` (D195).
- `okm migrate status` lists an unfinished backfill under the target table: migration, step, rows so far, last key, and state.
- `okm migrate check` replays every migration into a scratch schema, plans each result back to that file's catalog, checks the previous catalog, requires the last catalog to match the schema, and lints the history (D196). Success prints `ok N migrations`. A remaining step is OKM1547, including a fork (`migration X was generated from a different parent than Y`). An expand migration that drops something the previous catalog relies on is OKM1548. A stale head is OKM1549 and the fix is `okm generate`. A protected target is refused: point the command at a throwaway Postgres. `--allow-protected` does not apply.
- `defineConfig({ lintFrom: "<migration id>" })` is the adoption baseline for `okm migrate check`. Files before that id are not linted. Apply still lints pending migrations only.
- `okm migrate status` prints `current`, `behind by expand`, `behind by contract`, `ahead by expand`, `ahead by contract`, or `failed at step N (resume with okm migrate apply)`. The command stays read-only on a protected target (D197).
- `okm migrate apply` on an empty target installs the head snapshot and `reference` rows, records `provisioned@<migration id>`, and does not replay steps. A non-empty target with no history is OKM1851. An empty protected target is allowed without `--allow-protected` (D198).
- `table({ reference: { key, rows } })` inserts a missing key on provision and on every apply. It does not update or delete. The rows stay on the schema and out of the catalog hash.
- `provision(target)` from `okmodel/migrate` provisions one configured target under the same rules.
- `okm migrate check --provision` compares that snapshot with a full replay. A difference is OKM1521 and names the object. The default check is unchanged.
- OKM1542 flags `insert`, `update`, `delete`, `merge`, and `truncate` outside a backfill step. Reference inserts are not migration steps, so they are not flagged.
- `okmodel/testing` exports `testing(schema, { driver })`. It opens a real driver pool (`open()` from `okmodel/pg/pglite`, or `open({ url })` from `okmodel/pg/postgresjs`) and returns `db`, `factories`, `expectQueries`, `isolation`, and `close`. A factory fills a required column from its type, replays from an optional seed, and `x.ref` reuses a row in the same tenant. `expectQueries` fails with the statements that ran and does not count transaction control. `isolation()` runs each tenant table's basic queries under tenant A against a row of tenant B and names a leak (D199).
- `okm seed <file>` calls the module's default export with that harness on the selected target. A protected target is OKM1850 unless `--allow-protected`. Several targets need `--target` (OKM1853). The command prints the rows the factories inserted.

#### docs

- `okm migrate check` has a CI recipe that starts Postgres and runs the command. The previous-catalog check is schema-level and does not prove application behaviour. Tenant targets and schema-per-tenant checking stay M5. Startup compatibility is the `connect()` check in D197, not this command.
- Provisioning and reference rows are documented, including where the rows live and what `--provision` compares (D198).
- `docs/testing.md` documents factories, `expectQueries`, `isolation()`, and `okm seed`. Spec section 20 names `okmodel/testing` as an export and uses `open()` from `okmodel/pg/pglite`.

### ♻️ Changed

- Drop default, a `NOT NULL` column with no default on an existing table, drop identity, `SET GENERATED ALWAYS`, and `ALTER ROLE` are classified contract. `okm migrate plan` prints each step's class and lock.
- A removed picklist or enum value, and a volatile default on an existing table, are filled by that batched backfill. The final rows match the single `UPDATE` they replace. `okm migrate plan` adds `about N batches` when a row estimate is available.
- OKM1534, OKM1535, OKM1536, and OKM1537 are errors, and they fire only when the statement is not the safe form. A type change that rewrites the table (OKM1538) stays a warning. `timestamp` without time zone, `varchar(n)`, `serial`, `json`, and an identity that is not generated always stay warnings on `okm check`.

### 🐛 Fixed

#### tooling

- `okm check` treats a column default and the cast Postgres stores for that column's type as the same value. `'x'` matches `'x'::text` on a text column. A different value still plans `SET DEFAULT`. The catalog keeps the text that was written.
- `okm check` also ignores a length or precision Postgres omits from that cast. `'x'::character varying` matches `varchar(10)`, `'x'::bpchar` matches `char(n)`, and a `timestamp(3)` cast without the precision matches the same literal. A cast to another type still plans `SET DEFAULT`.
- A provision that stops after creating objects and before writing `provisioned@` is OKM1851 on the next apply. The message names the object and says to drop the schema or database and run again. Apply does not replay over that target and does not delete it. Managed tables with no history row and no other objects are still empty.
- A table `renamedFrom` plans `ALTER TABLE … RENAME TO`, then renames a primary key, unique or check constraint, foreign key, index, or identity sequence when the name is the default `{table}_…`. A custom name stays. An add and a drop with no declaration is still OKM1530 (D194).
- Two serializable transactions in the conformance suite no longer write at the same time. One commits first, so the other is the only victim and the retry count stays one.
- `okm check` creates domain and enum types in its scratch schema before the stub tables, so a view over those columns can be sealed.
- A view, materialized view, table, sequence, or function that a plan drops and creates is granted again afterwards. Postgres drops the grant with the object.
- Introspection reads a constraint `nameKey` from the default name, so a check declared as `emailPresent` still matches the live database.
- `bun run db:up` binds three free host ports when 55432, 55433, or 55434 is already taken, and records them for the next CI step. Release smoke no longer stops when the runner is already using 55432.

## v0.3.0 — 2026-10-05

0.3.0 adds extensions, domains, functions and triggers, views, and roles and grants, and checks that each one round-trips.

### ✨ Added

#### dialects

- `extension()` from `okmodel/ext` declares an extension. `schema({ extensions })` stores those objects and, when the catalog is built, asks each one for its record. `citext()` (`okmodel/pg/citext`) and `pgTrgm()` (`okmodel/pg/pg_trgm`) are the built-ins. `pgTrgm.similar` and `pgTrgm.wordSimilar` are where filters.
- A second declaration of the same extension is OKM1813. A `citext` or `ltree` column whose extension is missing from a non-empty list is OKM1810. Omitting the list leaves the existing dependency check (OKM1020).
- Migrations create an extension before the tables that use it, upgrade with `ALTER EXTENSION … UPDATE` (the step is `path-unverified` until apply checks `pg_extension_update_paths`), move a relocatable extension with `SET SCHEMA`, and drop with `DROP EXTENSION` and no `CASCADE`. A downgrade or a non-relocatable move is OKM1814. Apply checks `pg_available_extensions` before any statement (OKM1811). An unpinned declaration matches whatever version is installed.
- `pgTrgm.gin()` and `pgTrgm.gist()` store a `using gin` or `using gist` index with `gin_trgm_ops` or `gist_trgm_ops`. The plan creates that index, and introspection of it matches the declaration.
- `t.domain(name, base, check)` is a catalog type. The column's TypeScript type and codec are the base column's. Creating the domain, changing its check, and dropping it are planned. A check change is `ALTER DOMAIN … ADD CONSTRAINT … NOT VALID`, then `VALIDATE CONSTRAINT`, then a drop of the previous check, and never `CASCADE`. Changing the base type is OKM1020. An enum cannot be the base (OKM1060).
- `fn()` and `trigger()` from `okmodel/fn` declare functions and triggers. `schema({ functions, triggers })` stores them. A function's identity is schema, name, and argument types, so overloads are distinct. A trigger's identity is table and name. plpgsql without `dependsOn` is OKM1824. `security: "definer"` without `searchPath` is OKM1823.
- A plan creates types and tables, then functions, then triggers. The same signature is `CREATE OR REPLACE` and the step is marked `behavior: change`. A return-type change drops dependents and recreates them, and never uses `CASCADE`. A drop goes in reverse and is refused while a dependent remains (OKM1821). Triggers are dropped before their functions.
- `timestamps({ enforce: "trigger" })` adds a before-update trigger and its function, with timestamps provenance. `LANGUAGE sql` that starts with `BEGIN ATOMIC` takes its dependencies from `pg_depend`.
- `view()` and `materializedView()` from `okmodel/view` declare views. `schema({ views })` stores them. A view is SQL with declared columns. Appending columns is `CREATE OR REPLACE` and the step is marked `behavior: change`. An incompatible replace, or a change to a column the view reads, drops the dependents and recreates them, and never uses `CASCADE`. A drop goes in reverse and is refused while a dependent remains (OKM1821).
- A materialized view has no `CREATE OR REPLACE`. Creation is `WITH NO DATA`, and populate is a planned data step. `refresh: "concurrently"` needs a unique index (OKM1822). Scratch verification reads column dependencies from `pg_depend` and stores the server reprint of the query.
- `db.views.<name>.find(...)` reads a view. Writes are not on the handle. A view that exposes the tenant key takes the tenant predicate. A view that reads a tenant table and does not expose the key is OKM1820 in `okm check` unless declared `global("reason")`.
- `defineConfig({ roles: { migration, app } })` adds role, grant, and default-privilege objects. A name is external unless it is listed in `managed`. A managed role is created when `pg_roles` does not have it, altered in place, and never dropped. Grants and default privileges are for the application role on every managed table, view, materialized view, sequence, and function. Fine-grained grants stay in M2.

#### tooling

- `okm ext list` prints the extensions the connected server can install and the version that is installed. `okm ext check` compares those versions with the schema. A missing extension is OKM1811. A pin the server does not meet is OKM1812. `okm ext test` and `okm ext scaffold` are not in this version.
- `okm doctor` lists the triggers on each table. `okm doctor OKMxxxx` prints that code. When `roles` is set, doctor also checks that an external role exists, that a managed role can be created (`CREATEROLE`), and that the application role can reach each managed object (OKM1825).
- The 0.3 gate pushes an extension, a domain, a function, a trigger from `timestamps({ enforce: "trigger" })`, a view, a materialized view, and roles onto an empty database, checks for no drift, alters each one, and removes it without `CASCADE`. An extension the server cannot install is OKM1811 before any statement.
- Apply runs migrations as the migration role. When that role exists and is not `current_user`, the runner issues one `SET ROLE` before any statement and records it on the run report. The statement is not a plan step. `CREATEROLE` is checked before any statement when the plan creates or alters a role. `CREATE ROLE` has no `IF NOT EXISTS`; a role that already exists is skipped.

#### docs

- Known limits: a typed call such as `fn.slugify(col)` is not in this version, `inspect()` does not list triggers, a plpgsql body is `prosrc`, and a `BEGIN ATOMIC` body is the server reprint.
- Known limits: a view is SQL plus a declared column list, and `db.views.<name>.find(...)` is read-only. The query builder form (`view(name, (q) => q.from(...))`) is not in this version (D190). Column dependencies come from `pg_depend`. The stored query is the server reprint. `refresh: "concurrently"` is not stored by Postgres, and the plan's first populate is a plain `REFRESH`. `security_invoker` is not set.
- Known limits for roles and grants: fine-grained grants are M2, a role is never dropped, OKM1825 is doctor only, and a function grant is `name(argTypes)`. The non-owner RLS check moved to M2.
- Known limits name this version. Typed `fn` calls, builder-defined views, `okm ext test`, `okm ext scaffold`, column-level grants, and row-level security stay unbuilt. A domain check or a `BEGIN ATOMIC` body that differs from the Postgres reprint only by parentheses or casts is still a plan change. `okm check` does not warn. Write the text Postgres prints.
- The README names PostgreSQL 15 to 18, lists what 0.2 and 0.3 ship, and adds `okm ext list`, `okm ext check`, and `okm doctor` to the command table. The size rows are the `bun run size` output. The version line is 0.3.0 and the 0.3 roadmap item is done.

### ♻️ Changed

- Startup gzip replaces lazy chunk ids with a fixed id of the same length before compressing, so a chunk whose only change is its content hash does not move the number.

### 🐛 Fixed

- `okm check` reprints each view and materialized view with `pg_get_viewdef` on the connected server before it compares. A query Postgres 15 prints differently from Postgres 18 is not drift after push. A query that reprints to something else still is.
- `okm_meta` and `okm_history` stay out of the author diff. Plan, push, check, and doctor neither create nor drop them, in either direction.
- A primary key's name key is `pkey` in the schema and in introspection. `CREATE TABLE` writes that constraint's name, so a name other than `{table}_pkey` round-trips. After push, `okm check` reports no drift for a plain key, a composite key, and a named key. When `okm_meta` already exists, `okm check` compares the database with the schema and reports OKM1520 if they differ.
- A plan treats a schema type spelling and the Postgres `format_type` spelling as the same type (D191). `timestamptz` matches `timestamp with time zone`, and the same for `timestamp`, `time`, `timetz`, `varchar(n)`, `char(n)`, and the integer, boolean, float, and `decimal`/`numeric` aliases. Length, precision, scale, and array ranks stay. An unknown name is compared as written. `varchar(20)` to `varchar(30)`, and `timestamp` to `timestamptz`, still alter. After push, `timestamps({ enforce: "trigger" })` plans to no steps.

## v0.2.1 — 2026-10-05

0.2.0 was tagged but never published to npm, so 0.2.1 is the first public release and includes everything listed under 0.2.0.

### ♻️ Changed

- `bun run type-cost` prints a `query-200+batch` row (a `batch` of an insert, an update and a delete). It has no ceiling. The types of `batch` are unchanged: refusing `restore` and `expect` at compile time was measured and not built, and the known limits say why (D184).

### 🐛 Fixed

- The release workflow now publishes the tarball by explicit path (`npm publish ./packed/okmodel.tgz`). A bare `packed/okmodel.tgz` was read by npm as a `user/repo` git shorthand, and the publish step tried to clone `github.com/packed/okmodel.tgz`. A test now fails when any `npm publish` argument in a workflow does not start with `./` or `/`.
- `t.id()` on Postgres 15 to 17 with `schema({ requires })` not declared no longer fails with the raw `function uuidv7() does not exist`. `okm migrate apply` and `okm push` raise OKM1812 before they send any statement, so nothing is created, not even `okm_meta`. The message names the column, the migration and the server version, and the fix names both options: Postgres 18 with `schema({ requires })`, or `t.id({ default: "uuidv4" })`. A server that already has a `uuidv7()` function is not refused. Nothing changed in `connect()` or the runtime entry.

## v0.2.0 — 2026-10-05

### ✨ Added

#### contracts

- `Input` is the row a validated insert accepts. `OkmError` carries `issues` (`path` and a message key) when validation fails.

#### dialects

- `schema({ tenancy: columnTenancy({ key: "tenantId", type: "uuid" }) })` rewrites tenant tables once before compile. Each gains a guarded uuid key, a primary key of `(id, tenant key)`, and `UNIQUE` on those columns. `.unique()` becomes `UNIQUE (tenant key, column)` unless `.unique({ global: "reason" })`. Foreign keys between tenant tables include the tenant key. `global("reason")` opts a table out.
- A reference can list several target columns. `along` names the other local columns, so a composite foreign key is an ordinary constraint. Relations join on every column of the key.
- `t.id()` still defaults to database `uuidv7()`. `t.id({ default: "uuidv4" })` uses `gen_random_uuid()`. `t.id({ default: "none" })` has no default and is required on insert. A column choice wins over `schema({ defaults: { id } })`.
- `schema({ defaults: { id } })` sets the generator for every bare `t.id()`. `"uuidv4"` and `"uuidv7"` stay database defaults. A function is filled in the application.
- An OKID id is `text` with collation `C`. Collation is part of the catalog: create, diff, introspect, and plan.
- `.hidden()` stays out of default selects and includes, and is returned only when a root `select` names it. `.sensitive()` redacts the value in logs, errors, and `inspect()`.
- `filters()` is synchronous and throws OKM1123 when `allow`, `sort`, or `relations` names a hidden field. `parse()` loads the parser on first use.
- `schema({ traits })` applies those traits to every table. A table opts out with `omitDefaults` and a reason. A field the table already declares is OKM1012.
- `archivable()` turns a table's unique constraints into partial unique indexes (`WHERE archived_at IS NULL`). The primary key stays a full constraint. A tenant unique keeps the tenant key and the same predicate.
- `contains`, `containedBy`, `overlaps`, `hasKey`, `hasAnyKey`, `path`, and `matches` filter json, array, range, and tsvector columns. Text `contains` stays a substring. The value, key, or path is a parameter, and a regconfig name is checked before it is bound.
- `json.set`, `arr.append`, and `arr.remove` are namespace exports used inside `update`. Importing one does not pull the others.
- `.validate()` stores rules on a column. A table `validate` section stores rules by field, and `$row` stores cross-field rules. `schema({ validation })` and `table({ validation })` store the switch. `schema()` does not pack or run them.
- `schema({ validation: true })` marks that schema's insert body as `Input`. A boolean that is not the literal `true`, an object form, and a table-level `validation` switch do not change the type. The validate methods are added by importing `okmodel/validate` and are not part of the table type.
- Importing `okmodel/validate` types `insert.validate`, `insert.check`, `pick`, `omit`, `update.validate`, and the Standard Schema members on a table that validates, by module augmentation. A program that does not import it does not see those types and pays nothing for them. The `Input` mark follows the schema's `validation` option or the table's own, in the boolean and object forms.
- `manyThrough("labels", { through: "taskLabels" })` declares a to-many relation through a join table. Name `from` and `to` when the join table has more than one foreign key to a side. It works in `include`, in `has` / `none` / `every`, and in filters. The join rows and the targets carry the tenant and active-set predicates, so a row in another tenant or archived never shows. The relation carries its own resolver and emitter, so a schema without one does not ship them.
- `t.custom({ ..., accepts: ["Object"] })` names the object kinds a custom codec takes. Without it every object is refused for that column (OKM1121).

- `table({ presets })` and `trait(name, { fields, presets })` declare named, typed query refinements. A preset is `(q, ...args) => q`, its arguments are typed, and the builder has one method, `where`, which adds a predicate. No method removes or replaces one. A reserved or client-method name is a type error. `PresetQuery` is exported for presets written apart from the table.
- A trait's presets are merged into each table's set through the trait object. A schema-level trait's presets reach every table that keeps the defaults. A name defined by a table and a trait, or by two traits, is OKM1040, and its fix names both sources.

#### adapters

- `okmodel/pg/pg` connects with node-postgres, and `okmodel/pg/bun` connects with Bun.sql. Both are optional peers. The default stays postgres.js. Bun.sql loads only on Bun.
- node-postgres cancels an in-flight statement and returns notices. Bun.sql does not abort an in-flight statement and does not surface RAISE NOTICE. Neither describes a statement without running it. A plain pool of either exits after the last query.
- A postgres.js, node-postgres, or Bun.sql connection reserved for `tx()` that is lost is dropped and never written to again. A COMMIT cut by a lost connection is `outcome_unknown` (OKM1401), and no ROLLBACK follows it.

#### runtime

- `okmodel/tenancy` exports `columnTenancy` and `global`. `for({ tenantId })` puts the tenant predicate on every read, write, include, and `has` / `none` / `every` filter. `unscoped("reason")` omits the predicate and `inspect()` shows the reason. Insert still needs `for()`. The root client omits tenant tables. Calling one is OKM1701. Input cannot set the key, including `{ allow }` (OKM1190). Naming it in a filter or an update is OKM1704.
- An index on a tenant table that does not lead with the tenant key is OKM1706. A global table that references a tenant table is OKM1705. `set null` and `set default` are refused when the foreign key includes the tenant key.
- `registerTenancy()` records the tenancy check. A tenant key set by input is OKM1190. The package does not register the rule on import. An application that does not import `okmodel/tenancy` does not load that code.
- `connect()` refuses a Postgres server below 15 with OKM1803. `schema({ requires })` that names an older major keeps the OKM1802 check instead.
- `okmodel/ids` exports `uuidv4`, `uuidv7`, and `okid`. Pass one to `.default()` or `defaults.id`. A literal passed to `.default()` stays a database default. `.defaultSql()` stays a database expression. The generated value is not in the catalog, so changing a generator does not produce a migration. Insert fills each omitted value once, including each row of a batch, and the returned row carries it.
- `connect({ generators })` replaces a built-in generator by name.
- An operator that does not fit its column fails with OKM1124. The message names the column type and the operators that column accepts. Text search on a text column says it needs a tsvector column.
- A table records the file and line where it was defined. `inspect()` shows that location on the catalog rules, a schema error includes it, and `okm` prints it. The catalog hash does not.
- `okmodel/safety` is the registry later checks plug into. `registerRule` adds a rule, `verify` throws OKM1190 with every violation in stable order, and `safety.property` fails when rule order changes the verdict.
- `okmodel/traits` exports `timestamps()` and `trait()`. `timestamps()` adds `createdAt` and `updatedAt`. Insert leaves both to `now()`. Update sets `updatedAt` to `now()` and leaves `createdAt`. Input cannot set either, including `{ allow }`. An application that imports no trait does not load that code.
- `registerTimestamps()` records the timestamps check. A timestamp set by input is OKM1190. `{ allow }` does not clear it.
- `registerFieldExposure()` records the hidden, sensitive, and guarded checks. A hidden field shown, a sensitive value revealed, or a guarded field set without `{ allow }` is OKM1190.
- Unknown keys are dropped on insert and update. A guarded field is OKM1190 unless `{ allow }` names it. `allow` does not unlock a primary key on update.
- `okmodel/traits` exports `archivable()`. It adds `archivedAt` and `archiveId`. `archive()` returns `{ count, archiveId }` and hides the matching rows, including named children, in one statement. `restore()` returns `{ count }`, clears both columns, and brings back only rows that share that `archiveId`.
- Reads, updates, and deletes see the active set. `withArchived()` and `onlyArchived()` change that view. `delete()` stays permanent. Purge is `onlyArchived().delete(...)`. A dynamic call on a table that is not archivable throws OKM1052. `strategy: "table"` throws OKM1061.
- `registerArchive()` records the archive rules. An application that does not call `archivable()` does not load the archive statement.
- `okmodel/validate` exports `v`. Importing it adds `insert.validate`, `insert.check`, `pick`, `omit`, `update.validate`, and the Standard Schema surface. The engine loads on the first validated call. An application that does not import it does not load that code.
- A validated write runs transforms, then derived checks (length, required, integer range, precision, picklist, uuid, json), then the caller's rules. A failure is OKM1200. A value returned by `validate()` is frozen and is not checked again. `{ validate: false }` skips that call.
- A write that would validate throws OKM1201 before any statement, and before a transaction is opened, when `okmodel/validate` was not imported. The category is `input`. A schema that does not enable validation still writes. A failed engine import still rejects the call.
- `page({ orderBy, limit, after })` returns `{ items, next }`. It is a keyset on `orderBy` with the primary key appended, and it is stable while rows are inserted. The cursor holds the order and the values as the database wrote them, so a timestamp keeps its microseconds. A cursor used with another `orderBy`, or one `page()` did not return, is OKM1130. The tenant and active-set predicates apply to every page. The planner loads on the first `page()`.
- `aggregate({ where, groupBy, count, sum, avg, min, max, orderBy, limit })` returns grouped rows with the tenant and active-set predicates of any read. `groupBy` needs `limit` or `.all(reason)`. `orderBy` takes `groupBy` fields. There is no `having` and no `bucket`. A hidden field is refused. The planner loads on the first `aggregate()`.
- Aggregates decode with the source column's codec. `count` is a number, `min` and `max` follow the column, and `sum` and `avg` keep the value type of the column: an exact decimal string for `numeric` by default, a number for `numeric` with `as: "number"` and for integer and float columns. A column whose value is neither a string nor a number is OKM1124.
- `.required()` on `one()` and a `one()` without `orderBy` that matches more than one row (`not_unique`) have real-Postgres tests, with `inList([])`, `notIn([])`, `has` / `none` / `every`, null ordering, and literal escaping.

- `tasks.pending().ownedBy(userId).find({ limit: 20 })`: a preset is a method on the table handle that returns the handle, so calls chain. They apply to `find`, `one`, `count`, `exists`, `aggregate` and `page`, and narrow the rows `update`, `delete`, `archive` and `restore` act on, including each item of a list `update`. `insert` ignores them. The planner writes the tenant predicate, the active set, the caller's `where`, then each preset's predicates, joined with AND, so a preset cannot remove the tenant predicate or reach an archived row.
- A write through a preset still needs a `where` or `.all(reason)`. A preset does not stand in for one (OKM1102).
- `inspect()` lists one `preset` line per call with the preset name, the fields it filters, who defined it (`table tasks` or `trait flagged`) and the source location. Values stay parameters in `sql()`.
- A preset name that is a client method or reserved fails with OKM1040 in `trait()` when the trait is built and in `connect()` before the first query. A preset that does not return its builder is OKM1121 when the call is planned.
- `registerPresets()` in `okmodel/safety` registers the rule that a preset adds predicates and never removes or replaces one. A property test composes random chains over a tenant table and checks the statement text and the rows on every read and write.
- `db.tx(fn)` and `db.tx({ isolation, retry, timeout, signal }, fn)` run `fn` in a transaction on one reserved connection. The callback gets a client `t` with the same tables, presets, tenancy, and archive handling. The call commits when `fn` resolves and rolls back when it throws. It exists on drivers with `transactions: "interactive"`; on any other it is OKM1111. `timeout` is milliseconds and covers the whole transaction, retries included.
- A nested `tx()` is a savepoint on the same connection. It refuses options (OKM1121). If the callback swallows a statement error, the transaction fails with that error instead of committing: Postgres would turn the COMMIT into a silent ROLLBACK.
- `retry` runs the callback again, in a fresh transaction, after a serialization failure or a deadlock. `outcome_unknown` and `cancelled` are never retried. The `timeout` is one deadline for all attempts.
- `db.batch([...])` runs writes as one atomic unit on every driver, with results in order. A failure carries `batchIndex`, or `null` at commit. Inside `tx()` it is a savepoint, so the transaction survives a failure. `.replica()` is OKM1840 and a read in the list is OKM1121.
- `t.afterCommit(fn)` runs after the outermost commit, in order, and never on rollback. An error in one goes to `hookm.onError` and never changes the result.
- `find({ lock: "update" | "share", wait: "nowait" | "skip" })` inside `tx()` appends `FOR UPDATE` or `FOR SHARE`, with `NOWAIT` or `SKIP LOCKED`. Outside `tx()` it is OKM1830. `t.advisoryLock(key)` takes a transaction-level advisory lock; a string is hashed.
- Every read and write takes `{ signal, timeout }`. An abort cancels the statement where the driver can and fails as `cancelled`; a timeout fails as `timeout`. Cancelling inside `tx()` rolls it back. `connect({ timeouts })` sets `acquire`, `statement`, `transaction`, and `idleInTransaction` in milliseconds.
- `connect({ hookm })` takes observers. `onNotice` hears server notices, `onTransaction` hears `start`, `commit`, and `rollback` (savepoints at depth 1 and up), and `onError` hears errors with no caller. An error a hook throws is dropped.
- `tx`, `batch`, and locks load on first use. A program that calls none of them pays 215 bytes minified and 225 gzip at startup.

#### tooling

- `engines.node` is `>=22`. The checks that can run do so on Node, Bun, and Deno, and the runtime entry is imported as an edge bundle. A runtime that cannot run a check prints the reason.
- `okm check` reports OKM1030 when a field has rules on the column and in the table `validate` section, or when `validation.style` disagrees with where the rules sit.
- `okm check` reports OKM1201 when the schema would validate and the project never imports `okmodel/validate`.
- The 200-table query probe has gated rows for a project with `okmodel/validate` imported and for one that uses `page`, `aggregate`, and `manyThrough`, each at its measured value plus 3 percent (D176). `scripts/app-relations.ts` is a reported app that uses those features.
- `startCutProxy` in `@okmodel/harness` cuts the next COMMIT on a TCP connection, and `registerTxSuite` runs one conformance suite of 38 cases on postgres.js, PGlite, node-postgres, and Bun.sql: serializable conflict and retry, a real deadlock, `skip` and `nowait`, timeout and abort kills, a cut commit and a cut batch, pool reuse with no leaked state, and savepoints. A driver that cannot do a case shows it as a skip with the reason.
- The 200-table query probe has two more gated rows, `query-200+presets` (19,180 / 7,128, ceilings 19,755 / 7,341) and `query-200+tx` (24,283 / 6,948, ceilings 25,011 / 7,156), each at the measured size plus 3 percent (D176).
- The 0.2 gate runs four property tests on real Postgres with a fixed seed (`OKM_PROPERTY_SEED`, default 20261005) that is printed on failure: `isolation.property` (random compositions of tenancy, traits, presets, relations, `include`, `aggregate`, `page`, writes, `archive`, `restore`, `batch` and `tx` with savepoints and retry, over two tenants with colliding keys, a one-connection pool and a concurrent run), `safety.property` (every safety rule registered together), `statements.shape` (the statement count depends on the shape of the call and never on 0, 1, 10 or 1,000 rows), and `archive.correctness` (archive, restore, cascade, partial uniques and `archiveId` against a model, inside `tx`, savepoints and `batch`). Each is shown to fail when a predicate is dropped on the wire.
- `scripts/app-full.ts` is a reported app with tenancy, `archivable()`, `timestamps()`, validation, relations, presets, `tx` and `batch` together. The size script prints it beside the plain app. It is not a gate.
- `batch-refusals.test.ts` runs every write kind in a batch, shows a blocked restore and a wrong `expect` refused with nothing written, and shows both still work in `tx()`. `snapshot-reads.test.ts` shows every read shape is one statement inside `tx({ isolation: "read committed" })` and that a reader never sees half of a committed write. `raw-sql-paths.test.ts` fails when the client or a table gains a method that could take SQL text, or when the runtime layer starts to read the `sql` template. `codes-not-reached.test.ts` records that OKM1110, OKM1191 and OKM1702 are registered and not thrown in 0.2.

#### docs

- The README lists the key options. The quickstart stays on `t.identity()`. Schema says how ids are generated and how to change the default.
- The roadmap is a public board. Each release is a milestone, and a pull request ends with `Closes #N`.
- The README shows a jsonb `contains` filter and an array update with `arr.append`.
- The size page records the no-trait startup graph at 83,043 minified bytes and 27,666 gzip. The gates stay. An application that uses `timestamps()` measures 85,744 / 28,503, and that figure is not a gate.
- Spec section 9 uses `columnTenancy` and `global("reason")`. The size page records the no-tenancy app at 85,356 / 28,361. The gates are that measurement plus 3 percent (D160). Column tenancy measures 91,802 / 30,411 and is not a gate. The 91,000 / 30,000 cap stays.
- D170 accepts the featureless app at 87,148 / 28,938. The gates, the cap, and the 7,100 type probe stay. An application that uses `archivable()` measures 95,725 / 31,604 at startup and is not a gate. A unique a trait adds after the tenancy rewrite is still not widened.
- Validation is opt-in. OKM1030 is reported by `okm check`, not while `schema()` compiles. D172 records why the first build was rejected and where the engine lives.
- D174 moves the missing-import check to the first write. The typed surface arrives in P27 as a module augmentation in `okmodel/validate`.
- Spec sections 6.2, 10 and 12 describe `manyThrough`, `page`, `aggregate`, and the decode rule. `iStartsWith`, `iContains`, and `iEndsWith` are not in 0.2 (D176); use `ilike()` with an escaped pattern.
- Spec section 6.2.1 describes presets: order of predicates, which calls they reach, names, inspection, and the OKM1040 and OKM1121 cases. D180 records the P28 size and the choices made. Presets are out of the known limits.
- D176 records the first P27 build (+1,425 / +431 over the stop line), the one redesign in which the relation carries its own emitter, and the probe policy.
- Spec section 15 gives `timeout` in milliseconds and says a nested `tx()` takes no options. D181 records the P29 numbers and the choices.
- 0.2.0 "Safety" adds tagged operators, final safety verification, field exposure (`.hidden()`, `.guarded()`, `.sensitive()`), column tenancy, the `timestamps()` and `archivable()` traits with cascade to direct children, validation, `one`, `many` and `manyThrough` relations with `include`, `page` and `aggregate`, presets, `tx` with savepoints and retry, `batch`, row locks, advisory locks, and per-call `{ signal, timeout }`. Its limits were recorded in `docs/known-limits.md` (git history): a unique added by a trait after the tenancy rewrite is not widened; archive cascades to direct children only; `sum` and `avg` over a `text` column, and over a `bigint` read as `bigint`, are OKM1124; `iStartsWith`, `iContains` and `iEndsWith` are not in 0.2; a mixed-sign `interval`, a non-default `IntervalStyle` and a seconds offset on `timetz` are OKM1210 on read; `onRead` is stored and not applied; there is no JSON Schema export; `rls` tenancy is not built; on PGlite and Bun.sql a `tx` timeout or signal cannot kill a statement waiting on a lock; Bun.sql has no notices; batch-mode drivers (Neon, D1) have no adapter; `idleInTransaction` is a client-side timer; a table named `tx` or `batch` is shadowed; and an option or builder that is not in 0.2 throws OKM1061 and names its version. `restore` and any write with `expect` are not allowed in `batch` (OKM1121); use `tx()`.
- The known-limits page is rewritten in groups and says what happens for each limit. The size page and the README carry the feature-full app (113,705 / 37,506 at startup) and what the entry-chunk size pass could save (at most 31,173 / 11,081 on the plain app, not built).

### 💥 Breaking Changes

- `import { json }` is the write namespace (`json.set`). A json column is `t.json()`.

### ♻️ Changed

- A push to main runs check and attest. The Postgres suite and the tarball job stay on pull requests, the release workflow, and the weekly run.
- A declared server below 18 that uses `uuidv7()` fails with OKM1812, and the message names `defaults.id`.
- `okmodel/pg/pg` and `okmodel/pg/bun` connect entries are gated at the measured size plus 3 percent (D156).
- `t.id()` and `t.identity()` stay omitted from insert and update. A plain primary key is writable on insert and omitted from update. Changing it is OKM1190.
- A postgres.js pool opened with TLS still lingers about 30 s after the last query on Node and Bun. A plain pool exits on its own. `close()` or `await using` releases it.
- A release checks the tag, packs one tarball, tests that file on Postgres, and publishes that same file. The GitHub Release closes the milestone.
- The npm description is one sentence.
- App startup is gated at 85,100 minified and 28,000 gzip (D158). postgres.js connect is 40,800 / 14,100, `pg` is 41,000 / 14,250, and Bun.sql is 39,800 / 13,800. PGlite stays 38,146 / 13,505.
- Synchronous `filters()` takes the app startup graph to 84,907 / 28,017, past the gzip gate. The gates move to measured plus 3 percent (D160): app startup 87,454 / 28,857, postgres.js 41,519 / 14,352, PGlite 38,620 / 13,613, `pg` 41,677 / 14,543, and Bun.sql 40,545 / 14,096. The 91,000 / 30,000 cap stays.
- `filters()` returns the parser directly. The promise is on `parse()`, which is what a request handler awaits.
- A signal or timeout, a watched query, checkout, listen, stream, the server-version query, and the fix text for write and include errors load on first use. Error codes, messages, SQL, and catalog output stay the same. The no-trait startup graph goes from 85,568 / 28,329 to 83,043 / 27,666. The gates stay.
- P24 takes the no-tenancy app from 83,043 / 27,666 to 85,356 / 28,361. The gates move to measured plus 3 percent (D160): app startup 87,900 / 29,210, postgres.js 40,200 / 14,090, PGlite 37,800 / 13,450, `pg` 40,900 / 14,410, and Bun.sql 39,700 / 13,940. The 91,000 / 30,000 cap stays.
- P27 takes the no-tenancy app from 87,408 / 29,001 to 88,278 / 29,326. The gates move to measured plus 3 percent (D160), capped at 91,000 / 30,000: app startup 90,900 / 30,000, postgres.js 41,600 / 14,600, PGlite 39,300 / 13,980, `pg` 42,400 / 14,920, Bun.sql 41,200 / 14,470.
- P28 takes the no-tenancy app from 88,393 / 29,385 to 88,723 / 29,553 (+330 / +168), inside the stop line of +600 / +180. No gate or ceiling moves. `query-200` measures 17,062 / 6,259 (+143 / +40 over P27b) under 17,300 / 7,100.
- A `ReadBuild` receives the call it builds for, so `aggregate` writes the `where` of the call after presets were applied and not the one it was created with. The planner reads `ruleLines` for the archive set and for presets.
- `sum` and `avg` over a field typed `number` or `string` pass the types, and the result has the type of the field. A `bigint` field typed `bigint` is OKM1124.
- OKM1130 also covers a cursor that `page()` did not return.
- P27b takes the no-tenancy app from 88,278 / 29,325 to 88,393 / 29,385 (+115 / +60). No gate or ceiling moves. The gated 200-table probes do not move; `query-200-validate` is 24,888 (+3).
- In a `where`, a bare object is OKM1121 for every column and `eq(value)` is the equality form for any object value (Temporal, arrays, ranges, json). The comparison operators and `not` take the codec's objects as operands.
- P29 takes the no-tenancy app from 88,723 / 29,553 to 88,938 / 29,778 (+215 / +225), inside the stop line of +1,400 / +400. No gate or existing ceiling moves. `query-200` is 17,078 / 6,271 (was 17,062 / 6,259).
- A table named `tx` or `batch` is shadowed by the client method.
- `withTenantScope` is removed from `src/runtime/plan.ts`. Nothing called it since `withRowFilters` took its place. No behaviour changes.

### 🐛 Fixed

- `batch` refuses a `restore` and any write that carries `expect` with OKM1121, before any statement is sent, on every driver. Both are checked against the result of their statement, and a batch used to report that after it had committed, leaving its other writes in place (D183). The error names `tx()`.

- A read of an `interval` or `timetz` column no longer fails with OKM1210. `interval` decodes what Postgres sends (`01:30:00`, `1 year 2 mons 3 days 04:05:06.5`, `-2 days`) and an ISO-8601 duration. `timetz` decodes `01:02:03+03` and `±HH:MM`, and the offset is `±HH:MM`. A negative `Temporal.Duration` is written with a sign on each field because Postgres refuses a leading minus (D179). An interval that mixes signs and a `sql_standard` or `postgres_verbose` `IntervalStyle` stay in the known limits.
- `insert` and `update` `set` refused every object value with OKM1121, including the Temporal values of the default `timestamptz`, `timestamp`, `date`, `time` and `interval` codecs, json and jsonb values, arrays, bytes, ranges and points. A column now takes the objects its codec declares and OKM1121 stays for any other object, so an operator-looking object never reaches a scalar column. A `Date` is not an input of any default codec and is still refused.
- A range object without `empty` is OKM1210 before any statement. It was sent to the database as a malformed literal.
- `eq()`, `lt`, `gt`, `between`, `inList` and `not` on a Temporal, array, range or json column failed with OKM1121 for the same reason.
- `insert([...])` typed every key as required on each row, though the runtime already filled an omitted key with `DEFAULT` per row. Rows in one list may now omit different optional keys or pass `undefined`; `null` stays NULL.
- postgres.js crashed with an uncaught `socket.write` when a reserved connection was used after its socket closed, and put a closed connection back in its pool on `release()`.
- node-postgres raised an unhandled `error` event when a checked-out client lost its socket, and returned that client to the pool.
- Bun.sql parked a reserved connection that had been lost.

## v0.1.1 — 2026-10-03

### ✨ Added

- The published README is the newcomer page: install, a default-exported schema, `okm push`, then `okm generate` and `okm migrate apply`, a shared client, insert, find with an include, and `safe` / `OkmError`.
- `bun run check` fails when `README.md` contains a relative link or an image.
- `bun run verify` runs the Postgres suite against Docker on this machine. One version by default (`POSTGRES_VERSION`, or 17). `--all` runs every supported major. CI stays the authority for a release.
- A connected client implements `Symbol.asyncDispose` when the runtime has it, so `await using` closes the pool. `close()` can be called again.

### ♻️ Changed

#### tooling

- The quickstart test runs `okm push`, and `okm generate` followed by `okm migrate apply`, against Postgres in the postgres job.
- The Release workflow publishes only from the tag `v` plus the `package.json` version, and the message names that tag when it refuses.
- Supported Postgres majors are 15, 16, 17, and 18. 13 is past end of life, 14 ends in November 2026, and 15 is the floor. A pull request runs the suite on 15 and 18 and the tarball job on 18. The release and a weekly run cover every supported major for both, and the release waits for that matrix and for a fresh install of the packed tarball. A file that cannot run on the topology is named, with the reason, in one list.
- CI runs on a pull request and on a push to main, so a pushed branch with a pull request runs once. A newer run cancels the older one on the same ref.
- The topology no longer rewrites passwords for Postgres 13. Replication still uses scram-sha-256, the server default from Postgres 14 on.
- After publish, a smoke install of that version from npm runs the quickstart against Postgres and fails when the version or its provenance is missing. The GitHub Release notes are the matching changelog section. Third-party actions are pinned by commit SHA, and two releases cannot run at the same time.
- npm metadata now has a description, keywords, a homepage, and a bugs URL.
- A pull request that cuts one bare version to the next, with the notes under the new `## vX.Y.Z` heading, is accepted with an empty Unreleased section.

#### docs

- The README and the package description say okmodel is catalog-first and PostgreSQL first, that version 0.1 supports PostgreSQL only, and that the schema is the single source for migrations and queries. A table of contents and a 0.1–0.5 roadmap replace the limits table. Size keeps the runtime entry, app startup, and cold import.

### 🐛 Fixed

- `find` with a to-one `include` returned null for the related row when that table had no primary key. The first projected column is the presence check in that case.
- Identity columns failed in `okm push` and `okm generate` and are fixed.
- A script that never calls `close()` exits after its last query. A plain postgres.js pool unrefs its sockets and does not start the idle timer. A process that stays up keeps its connections. A pool opened with `ssl` still uses the driver's socket and the 30 second idle timer.

## v0.1.0 — 2026-10-03

### ✨ Added

#### contracts

- `sha256` is a pure-TypeScript SHA-256 in the contracts layer. Fixture hashes use it.
- Catalog objects share one envelope: kind, identity, owner, definition, dependencies, and provenance. Tables, columns, indexes, constraints, sequences, and enum types are built here. Views, functions, triggers, extensions, roles, grants, and default privileges use the same envelope.
- An enum is a catalog object of kind `type`. Identity is `(namespace, name)`. The definition is the ordered label list, and that order is part of the catalog hash. Each column that uses the enum depends on the type.
- Constraint and index names are generated from a stable key. A name past the dialect limit keeps a SHA-256 suffix. Renaming a field does not rename those constraints or indexes.
- A catalog serialises to canonical JSON with a version field. The hash is SHA-256 of that JSON, so the same catalog yields the same bytes on every runtime. Namespace templates stay templates. The hash and the serialised text are computed on first use.
- `loadTrustedCatalog` checks the stored hash and version, then trusts the objects. It does not rebuild the catalog. `parseCatalog` stays the validating read.
- A declared rename rewrites identifier references inside check expressions, index predicates, and generated expressions. String literals stay as written. Constraint and index names stay.
- The driver contract is types only: `open` returns a pool with `execute`, atomic `batch`, `reserve`, `stats`, and `close`. Optional `stream`, `describe`, `listen`, and `cancel` follow capability flags. `DriverError` carries the server fields, `kind` (`timeout`, `cancelled`, or `outcome_unknown`), and `batchIndex` (`null` when the failure is the commit).
- `OkmError` carries `kind`, `category`, `summary`, `fields()`, `toHttp()`, `log()`, `retryable`, and `fix`. `safe()` returns `{ ok, value }` or `{ ok, error }`. `error.match` handles a category or `_`. `OkmError.is` narrows the kind and, for a registered table, the columns. Row values stay out of the error unless `includeValues` is set, and `log()` never prints them. `cancelled` is not retried. Every timeout is kind `timeout`. OKM1401 (`outcome_unknown`) is not retried and its fix says to check an idempotency key.
- `nearestName` suggests a close name for an unknown table, field, preset, or option. The error still lists the accepted values.

#### dialects

- `okmodel/pg` builds Postgres column types: keys, numbers, text, boolean, bytea, json, date and time, ranges, network, point and line, tsvector, ltree, enums, arrays, and `custom`. Each one compiles to a catalog column. `citext` and `ltree` record an extension dependency. `t.domain()` throws OKM1061 until 0.3.
- Codecs default to decimal strings for bigint and numeric, and to Temporal for timestamps. `t.bigint({ as: "number" })` and `t.numeric(p, s, { as: "number" })` override a field. `jsonReplacer` writes a bigint as a decimal string.
- `.picklist()` narrows a string column to a literal union and can add a CHECK. An empty list or a repeated value is OKM1060. A value outside the list is OKM1210.
- `enum` and `domain` are exported under those names. An invalid enum definition is OKM1060. `domain` throws OKM1061 and names 0.3. A label a codec rejects is OKM1210.
- Date and time codecs read the `Temporal` global. okmodel does not ship a polyfill. A missing global is OKM1210 and the message says to assign one to `globalThis.Temporal`.
- `table()` and `schema()` compile columns, references, indexes, checks, and unique constraints into a catalog. `one()` and `many()` declare relations. `manyThrough` throws OKM1061 and names 0.2. `morph` stays OKM1061 and says later. Options that arrive later throw OKM1061 and name the version (0.2, 0.3, or 0.4), or say later when no version is assigned. `schema()` defers the catalog document until `.catalog` is read.
- Postgres introspection builds a catalog from a schema. Copied partition primary keys and inherited indexes are left out. Check expressions and index predicates come back as the database's text. Enum labels are read from `pg_enum`, and a column of that type depends on it.
- `schema()` stores one type object per enum name. Columns that share the name share the object. Two different label lists for one name are OKM1020.
- The same DDL renderer plans a migration and builds a scratch schema, so a statement has one spelling.
- Tagged operators are one function per operator (`eq`, `lt`, `inList`, `or`, and the rest). An app that imports `eq` does not ship the others.
- `inc` adds to a numeric column in an `update` `set`. JSON and array operators are not in this version.
- `mapPostgresError` turns a `DriverError` into an `OkmError`. SQLSTATE picks the kind. A catalog constraint name (`{table}_{nameKey}_key`, `_fkey`, `_check`, or `{table}_pkey`) picks the column reason. `57014` without a caller abort is `timeout`.
- `Row`, `Insert`, and `Update` read a `Register` schema. `emitRowTypes` writes the same shapes (`Tasks`, `TasksInsert`, `TasksUpdate`). `schema({ types })` records `emitted` or `inferred`.

#### adapters

- `okmodel/pg/postgresjs` and `okmodel/pg/pglite` are separate entries. postgres.js and PGlite are optional peers, not dependencies of the core. One pool per endpoint. PGlite is a pool of one. Acquire timeout is OKM1846. Release runs `RESET ALL` and `pg_advisory_unlock_all()`. A timeout stays kind `timeout`. An abort from `signal` is `cancelled`. A commit whose connection dies first is kind `outcome_unknown` on `DriverError`, not an `OkmError`.
- Capability flags are readable per driver. `stream` on a driver that does not have it is OKM1111.
- `prepared: "named"` is not for transaction-mode poolers.

#### runtime

- `connect` from `okmodel/pg/postgresjs` and `okmodel/pg/pglite` returns a client typed by the schema passed in. postgres.js connects synchronously and the first query waits for the dialect check. PGlite connects asynchronously.
- Reads are `find`, `one`, `count`, and `exists`, with `where`, `select`, `orderBy`, `limit`, and `include`. A find needs a limit (OKM1101). A to-many include needs a limit (OKM1105). Includes are one LATERAL statement. `one` and `many` resolve through catalog foreign keys.
- `inspect`, `sql`, and `safe` report the plan, the statement, and `{ ok, value }` or `{ ok, error }`. Plans are cached by shape (FNV-1a, 64 entries). One endpoint until topology arrives. `stream` on a driver without it is OKM1111.
- SQLSTATE mapping and driver errors load on the first failure. The include planner loads on the first include. Checkout, describe, and stream load on first use. A successful find does not pay for them.
- Named prepared statements are opt-in (`prepared: "named"`). On a direct connection they were about 40 percent faster at p50 than unnamed. Unnamed stays the default. `prepared: "named"` is not for transaction-mode poolers.
- `insert`, `update`, and `delete` write rows. Unknown insert keys are dropped. A guarded field is OKM1190. A missing `where` is OKM1102 unless `.all(reason)`. `onConflict` is `"error"`, `"ignore"`, an update of named columns, or `{ on, return: true }`. `on` must name a unique constraint or the primary key (OKM1104). `expect` throws `not_found` when the count differs. Inserts chunk at 2048 parameters and commit together. A connection lost at commit is OKM1401 (`outcome_unknown`).
- Write planning loads on the first write. Conflict and upsert SQL loads only when `onConflict` is used. A plain insert does not load it. Hover on a row shows the field names and value types.
- `connect` reads the catalog hash from `okm_meta` in the same dialect query. Matching hashes return immediately. A database with no `okm_meta` skips the check. `connect({ requireMeta: true })` makes that missing hash OKM1520. The target name and `NODE_ENV` do not turn it on. Ahead by an expand migration is allowed. Ahead by a contract migration, or behind the code, fails with OKM1520. `loadTrustedCatalog` runs only on that mismatch, and only when `.okm/catalog.json` is present. `errors.http` is the default for `toHttp()` on errors thrown from the client. `toHttp(statuses)` replaces that default for one call.

#### tooling

- `okmodel/migrate` plans migrations. `defineConfig` lives on that entry. `okm build` validates the schema and writes `.okm/` (catalog, hash, emitted row types, and the table-name union for `references`). `okm generate` writes SQL only. `okm migrate plan <name>` prints the plan and its class. `okm check` reports a stale `renamedFrom` and a table file the schema does not import (OKM1024). Enum labels live in the catalog, not in a side file.
- An unexplained drop-and-add is OKM1530. The fix shows the line to add. The planner does not prompt.
- Removing a picklist or enum value needs `--replace table.column.old=new` (or `=null`). Without it, OKM1541's fix names the flag. The plan's expand step updates rows and keeps the old constraint; the contract step sweeps and swaps the constraint (`NOT VALID`, then `VALIDATE`). An enum removal recreates the type after that sweep: rename, `CREATE TYPE … AS ENUM`, `ALTER COLUMN … TYPE … USING`, then `DROP TYPE`. Adding a label is `ALTER TYPE … ADD VALUE`, marked non-transactional. `CREATE TYPE` is planned before the table. The type is dropped after the last column that uses it. Those data steps are plain statements. Batching them is later.
- `okmodel/testing` is reserved for 0.4 and is not an export in 0.1.
- `okm --version` and `okmodel --version` print the package version.
- Repository checks for layer imports, core purity, docs links and decision numbers, publint, arethetypeswrong, a `dist/` size ceiling, and bundle purity.
- `bun run bump next` moves the version to `<next release>-next.N` and leaves the changelog in place. `bun run bump release` drops that suffix and promotes Unreleased.
- Pull requests fail when the package version still matches the base branch, or when Unreleased gained no notes. A release that promotes Unreleased is allowed.
- `bun run db:up` and `bun run db:down` start and stop a Postgres primary with two streaming replicas. `POSTGRES_VERSION` selects 15 through 18.
- Tests can open an isolated PGlite database or a connection to that topology. They skip when Docker or Postgres is down, and fail when `REQUIRE_DOCKER=1`.
- Replay on either replica can be paused and resumed, and tests can read the primary insert LSN and a replica's replay LSN.
- A seeded generator builds schema fixtures of 10, 50, 200, and 500 tables, including a tenant-column variant, as a neutral description and Postgres DDL.
- Type correctness uses `expect-type` in `*.test-d.ts` files compiled by the TypeScript 7 typecheck. A wrong assertion stays in a fixture, and a test shows that `tsc` rejects it.
- `bun run type-cost` reads `tsc --extendedDiagnostics` and fails when an inferred 200-table type, the per-table rate, the emitted consumer, the tagged-operator surcharge, or the column sample exceeds its D133 ceiling. The gate compiles those fixtures against the built declarations. The source compilation is printed and is not gated, except the tagged-operator surcharge, which stays on the source number.
- `@ark/attest` runs on TypeScript 6 in its own CI job. It is not part of `bun run check`.
- `bun run bench` writes timings as JSON. Baselines can be stored beside the script; nothing compares them yet.
- `bun run catalog-bench` times canonical form, SHA-256, and topological order on the 200-table fixture. It prints the sample and does not enforce a ceiling.
- The replication test waits up to 30 seconds, matching its replay wait, so other Postgres tests can run beside it.
- The runtime-entry size gate is the measurement plus 10 percent: 6,100 minified bytes and 2,250 gzip (D144). A cold import on Node is the median of five fresh processes. CI fails above 25 ms (D134). Locally the script prints the 15 ms reference and records a finding above it.
- The 0.1 app startup budget is the startup graph after the trim: 77,524 minified bytes and 25,641 gzip, gate 79,849 / 26,410 (measured plus 3 percent, under the 86,688 / 27,800 cap). The total graph is printed and not gated. `okmodel/pg` is printed and not gated; a per-export tree-shake test and the app fixture are the gates. Connect entries stay gated on bytes (postgres.js 39,849 / 13,815, PGlite 38,146 / 13,505, measured plus 5 percent). Their cold import is printed, including a driver-stubbed sample, and is not gated. The 15 ms local reference applies to our own code with the driver stubbed. Adapter entries are gated on minified bytes that are not already in the runtime entry (postgres.js 15,093, PGlite 12,010). The app fixture's cold import is printed and is not the 25 ms CI failure. That failure stays on the runtime entry (D134), because the app runs `schema()` at import. Public subpaths are `okmodel`, `okmodel/pg`, `okmodel/pg/postgresjs`, `okmodel/pg/pglite`, `okmodel/migrate`, and `okmodel/internal`. `okmodel/testing` is reserved until 0.4 and is not exported.
- `bun run editor-check` compares hover, completions, and diagnostics from the TypeScript 6 language server with a snapshot. It also checks the row types `okm build` emits, including an enum column. TypeScript 7 has no language server, so the server is the dev-only `typescript-editor` package. It is not imported and not bundled. The check is part of `bun run check`.
- The Postgres CI job also runs the read and write tests.
- `bun run type-cost` also typechecks a find with filter, select, include, and orderBy on 10, 50, and 200 tables, against the built declarations. Instantiations stay under the D133 inferred-200 ceiling. The composite probe's own types ceiling is 7,100 (D140). The emitted-consumer measurement typechecks the row types `okm build` writes.
- `bun run bundle-purity` fails when a runtime bundle contains an npm package, or when `src/` imports the harness barrel. Adapter entries must leave `postgres` and `@electric-sql/pglite` external.
- A conformance suite runs the same driver cases on either adapter: execute, nulls, timestamps, numeric, bigint, json, arrays, batch (including a savepoint inside a reserved transaction), reservation, stats, close, and session reset. Cancel, timeout, and stream run only when the adapter declares them.
- Error-mapping conformance runs on postgres.js and PGlite: unique, not-null, check, foreign key, exclusion, serialization, deadlock, lock timeout, statement timeout, cancelled, connection failure, and `batchIndex` (a number, or null at commit).
- The error registry lists every spec §21 code (`code`, `title`, `summary`, `fix`) for `okm doctor`. It is not imported by the runtime entry. OKM1111 is listed for a call the driver cannot do.
- `bun run driver-bench` times `execute` against calling postgres.js directly. It prints the median and does not enforce a ceiling.
- The Postgres CI job runs the driver conformance suite with `REQUIRE_DOCKER=1`.
- `okm migrate apply` runs each migration in one transaction where Postgres allows it. `CREATE INDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE`, and `VACUUM` are their own steps. Every finished step writes a checkpoint in `okm_history`, with the catalog hash. A failure stops at that step and the next apply resumes. There are no down migrations. A data step runs as the statement the plan wrote.
- One session advisory lock covers the apply. A second apply fails at once with OKM1522. `lock_timeout` and `statement_timeout` are set on every step, and a lock timeout retries with backoff.
- A known pooler URL is refused unless `--allow-pooler` or `allowPooler` is set.
- Named `targets`. More than one requires `--target` (OKM1853). Two names for one database must agree on protection (OKM1852).
- A protected target allows read-only commands and expand. Contract, unclassified, push, backfill, seed, and history repair need `--allow-protected`. Drop and rollback stay refused. `push` is refused only when the target sets `protected`. A target named `production` is not special; production targets must set `protected`.
- `okm migrate status` reports each target's version, catalog hash, state (current, behind by expand, behind by contract, ahead, failed at a step), and whether it is protected.
- `okm push` applies the current plan as a prototype sync. `okm dev` starts a local PGlite database in `.okm/dev-db` when no target named `dev` is configured.
- The Postgres CI job also runs the apply tests.
- An API snapshot fails CI when a public subpath gains or loses an export. Each export is classified stable, experimental, or internal.
- The per-export tree-shake check fails when one `okmodel/pg` export keeps an unrelated module.
- A quickstart test packs the tarball, installs it in a fresh project, and runs the commands in the quickstart doc: `okm build`, `okm generate`, and `okm migrate apply`, then the read and write calls.
- The compatibility table is generated from the conformance run on postgres.js and PGlite.

#### docs

- The M0 gate findings are in `docs/m0-findings.md`, with a Resolved by column for each row.
- Spec section 21 records OKM1026 for a catalog dependency cycle and OKM1027 for a catalog document this version cannot read.
- `scripts/editor-check.ts` describes the language-server snapshot for row hover, column completion, and a missing column or table, and the same check on emitted row types. `docs/editor-check.md` is in git history.
- The quickstart, production checklist, environment recipes, known limits, measured size, API classification, compatibility table, and the 0.1.0 release checklist.

### ♻️ Changed

#### contracts

- Catalog serialisation, parsing, hashing, rename, and dependency order are no longer on the runtime entry. They stay in the catalog document module for tooling.
- `sha256`, `throwNamed`, `nearestName`, `catalogError`, and the catalog builders move to `okmodel/internal`. `okmodel` keeps `OkmError`, `safe`, the row types, and the driver types. `table` and `index` for a schema are `okmodel/pg`.
- SHA-256 round constants and the reserved-word set are built on first use. UTF-8 length and encoding share one helper. An ordering pass computes each identity key once.
- Catalog errors name the accepted value.
- A foreign key whose column type does not match its target is OKM1022. Foreign keys store `onDelete` and `onUpdate`.
- A table or schema option that the types accept but this version does not implement is OKM1061. OKM1060 stays an invalid column definition.
- A catalog dependency cycle is OKM1026. A catalog document this version cannot read is OKM1027. OKM1020 stays the code for an unknown table.
- An invalid column definition is OKM1060. A value a codec rejects is OKM1210. Messages name the accepted values.

#### dialects

- `schema()` builds the query model immediately and defers catalog object construction until `.catalog` is read.

#### tooling

- Source layers use the folder names `contracts`, `dialects`, `adapters`, `runtime`, and `tooling`.
- `okmodel` and `okmodel/pg` are built with code splitting. A shared module, including the catalog identity, is emitted once. The bundle-purity check fails when a module is copied into two outputs.
- The published `dist/` is 146975 bytes after code splitting (it was 169519 when each entry inlined the catalog). The ceiling is 184000 bytes, that size plus 25%.
- D133 ratchets type cost to the declaration measurement plus 25 percent, raises the `dist/` ceiling to 241000 bytes, and gates the 10-table app bundle at 48000 bytes minified, 15800 gzip, and 15 ms cold import. The tagged-operator ceiling stays 800 on the source measurement. The cold-import sample is the median of five fresh Node processes.
- `schema()` compiles unique, index, and check options only when a table sets them, so startup does not compile those paths.
- A plain identity key is built without the general JSON encoder, and ASCII identifier lengths skip the UTF-8 walk, so schema startup compiles less.
- Lint and format use oxlint and oxfmt. Layer and purity checks read imports from the Oxc AST.
- Declaration emit no longer requires `isolatedDeclarations`, so exported types may be inferred.
- The published package sets `sideEffects` to false.
- The harness barrel no longer re-exports Postgres or PGlite.
- Postgres tests share one Docker skip rule.
- Cold import fails on CI above 25 ms (D134). A local sample above the 15 ms reference is printed as a finding and does not fail the script.
- The runtime-entry gate is measured plus 10 percent (6,100 minified bytes, 2,250 gzip). The 25 ms CI cold-import gate stays on that entry. App startup and connect gates stay.
- `dist/` size is reported and no longer fails the check (D135). `size-budget.json` is removed. Adapter entries are gated on minified bytes that are not already in the runtime entry, so shared code is not counted twice.

#### docs

- The package description names typed queries, safe migrations, and replica-aware routing. The README is the 0.1 install note.
- Changelog area headings are the layer names: `contracts`, `dialects`, `adapters`, `runtime`, `tooling`, and `docs`.
- Normative docs match spec draft 22 and decisions D1–D143. The spec lists builders and options that throw OKM1061, and it says a production target must set `protected`. The spec registry names OKM1026, OKM1027, OKM1060, OKM1061, and OKM1210.
- The quickstart test runs the commands in `docs/quickstart.md`, including `okm migrate apply`. Production and preview `apply` run in CI. Creating a preview database, seeding, deploying, deleting it, and cloning production for rehearsal do not: those steps are infrastructure, and CI has no production clone.
- `okmodel/internal` has no stability promise. The README and the known-limits page say so, and its exports are marked `@internal`.
- `docs/release.md` includes starting the Release workflow from the GitHub Actions page on the `v0.1.0` tag, next to the `gh` command.
- Engineering standards (D129) are in `AGENTS.md` and the ship skill. Reports state runtime entry size, cold import, and type-cost change.

### 🐛 Fixed

#### dialects

- `schema().catalog` accepts an enum column. It no longer raises OKM1020 because the enum type was missing from the catalog.

#### runtime

- Inside `insert({ ... })`, completions list the property under the cursor and every insertable column not already written. Optional columns are optional keys. A guarded column, or one insert omits, stays out. One row stays one row.

#### docs

- `scripts/editor-check.ts` records that insert completions include the unfilled insertable columns. `docs/editor-check.md` is in git history.

### 🔥 Removed

- The M0 spike implementations are deleted. They remain on the `m0-spikes` tag. Findings stay in `docs/`. The row-type and operator fixtures remain so the type ceilings can be measured.
- The empty `okmodel/testing` export. The name is reserved until 0.4.
- Internal helpers leave the public subpaths. `okmodel/pg` no longer exports `compileColumn`, `emitRowTypes`, `mapPostgresError`, or the operator tag helpers. `okmodel/migrate` exports `defineConfig`, `MigrateConfig`, and `TargetInput`. The CLI imports its helpers from the package.
