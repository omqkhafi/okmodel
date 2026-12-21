# every-runtime-statement-names-its-schema — Every runtime statement names its schema

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A statement prints `"schema"."table"` and never a bare table name. The search path no longer decides which table a client reads or writes. This relaxes one rule of `decision:a-namespace-client-starts-in-its-schema-and-number-totals`: the first schema on the search path may be any schema, so OKM1804 is no longer raised for it. The rest of that decision stands. A catalog in a namespace still starts its connections in that schema, so raw SQL, a migration, and a function written by hand keep resolving as before, and the client sets nothing new.

**Where the schema comes from.** `schema()` builds every table with `ns: "public"` and a `ref` of `"public"."name"`. `connect()` places the schema once, before it opens a session. A managed table takes the namespace `okm build` recorded in `.okm/namespace`. An `external(...)` table takes its owner's schema from `.okm/externals`, a map of SQL table name to schema that `okm build` writes from the placed catalog, which is where the catalog snapshots already put it. A table in the catalog schema has no entry, and a project with no cross-schema table has no file. A schema in `public` with no outside table is returned as the object the app made. Any other schema is copied with `Object.create`, so two clients of one schema value keep their own placement. The statement text reads `table.model.ref`, a string built when the model is made or placed, so a call does no work for the schema.

**A pool that carries its path.** With no `.okm/namespace`, a client names tables in the first schema of the `searchPath` it was opened with, so a `searchPath`-selected schema (schema per tenant, a test scratch schema) keeps working. `connect({ searchPath })` and a driver pool opened with one both count: the driver pool records the path under `Symbol.for("okmodel.poolSearchPath")`, an enumerable property that a spread keeps. A recorded namespace always wins. A pool with neither prints `public`.

**What prints it.** Reads, writes, includes (morph targets and archive links included), path tenancy hops, the `okm_*` bookkeeping reads, the raw tenant guard, and the `to_regclass` name the row-level-security check resolves. Signed-context getters were already qualified and stay so.

**Feed bodies.** A feed function names `"schema"."okm_changes"`. `schema()` compiles it in `public`, `placeCatalog` moves it with the catalog namespace, and the DDL renderer names the schema it creates the function in. A transition table (`okm_new`, `okm_old`) takes no schema and stays bare. An existing database gets one `create or replace function` step per feed table the first time its catalog is planned, and nothing else changes. The reason is `pg_restore --data-only` and any session with `search_path = ''`: both fire the trigger with no schema on the path, and a bare `okm_changes` failed there.

**View and policy text.** A view or policy over an external table that lives in another schema prints `from "oke"."t"` after placement. A table in the catalog schema keeps the bare name that `okm migrate apply` resolves through its own search path. The catalog hash does not move for a schema with no outside table.

**Replication guards.** `okm check` reads three catalogs and writes nothing, and the runtime never reads them. A publication that lists an `okm_*` table of the catalog schema is OKM1807 and fails. A table of the schema that a subscription feeds is OKM1808 and warns: a logical subscriber applies rows without firing statement triggers, so `watch` there falls back to polling. An `okm_watch_*` trigger left disabled (`tgenabled = 'D'`) is reported as information. There is no catalog field and no migration step.

**Not changed.** Neon over HTTP is still refused for a catalog in a namespace (OKM1804), because raw SQL and hand-written functions still need a session path and no setting outlives a request there. A lock key and a watch channel still use the bare SQL name, so a key does not change between releases.
