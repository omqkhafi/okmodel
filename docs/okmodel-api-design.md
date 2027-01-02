# OKModel — API design (draft 26)

Status: normative specification, draft 26. The repository implements it through the 0.10.2 release. Decisions run D1–D300. Draft 18 applied the M0 gate decisions D115–D127 (evidence: `docs/m0-findings.md` in the repository); draft 19 added D128 (catalog error codes); draft 20 added D130 (column definition and codec error codes); draft 21 added D131 (removing a picklist or enum value); draft 22 adds D132 (reserved options, reference names); draft 24 adds the 0.2 operator set (section 10.1); draft 26 takes the primary-key and Postgres 15 floor edits made in P17G (D148, D151) and renames the uuid default to `uuidv4` (D153). Draft 26 records the shipped id builder shape (P19, D153, D154) and the `defaults.id` fix text. Supersedes drafts 1–21 of this file and the API sections of `orm-research-design.md`. Evidence for the draft-4 changes is in `okmodel-gap-research.md`.

Name: **OKModel** (short **OKM**). Package `okmodel` on npm and repository `omqkhafi/okmodel`, CLI bins `okm` and `okmodel` (same program), error class `OkmError`, error codes `OKM1xxx`, config file `okmodel.config.ts` (older drafts said `okm.config.ts`; the loader reads `okmodel.config.ts`), generated folder `.okm/`, metadata table `okm_meta`. The bin names are not npm package names, so a bare `bunx okm` without a local or global install could fetch an unrelated package; the README tells developers to install first (`bun add -d okmodel`, then `bunx okm`, or a global install).

Toolchain: **TypeScript 7** (the native compiler, still invoked as `tsc`) for typecheck, declaration emit and editor support, with `strict` on. TypeScript 7.0 has no stable programmatic API (expected in 7.1), so no OKModel tool may depend on the TypeScript compiler API: `okm` reads user TypeScript by executing it through the runtime and emits source as text (`okm pull`). Type-level checks need no compiler API: type correctness is asserted with `expect-type` style assertions in `*.test-d.ts` files compiled by `tsc`, and type cost (instantiations, check time) is read from the compiler's own diagnostics by a script; a tool that does need the API, such as `@ark/attest`, may only run in a separate CI job on the TypeScript 6 compatibility package (`@typescript/typescript6`, binary `tsc6`), never in the main checks (D114). M0 records both compilers for the editor-facing checks. Linting does not use typescript-eslint until it supports TypeScript 7. See D111.

**Internal goal:** Keep the data model understandable as the system grows, while safety, capabilities and correctness scale with it.

## 1. Decisions log

Decisions are one file each under `decisions/`. The index is [decisions/INDEX.md](decisions/INDEX.md). This file is the normative spec; every section states a rule, an example and the guard that enforces it.

## 2. Design rules and the internal goal

1. Every feature is weighed against the internal goal: the model must stay understandable as it grows.
2. A table is a self-contained module.
3. No imports between table files.
4. Cross-cutting behavior is a trait.
5. One error type, grouped into categories.
6. Explicit over implicit: unbounded reads, unfiltered writes, bypassing tenancy or presets, need a reason.
7. Safe defaults flow down; exceptions are declared where they happen.
8. Input from outside is data, never query structure (D14, D15).
9. Types are keyed by table name, shallow and flat.
10. Capabilities are known before running.
11. Every rule is enforced by types, runtime, `okm check` or CI.
12. Logical intent is the public contract; physical execution may change without API changes.
13. Every implicit behavior is traceable to where it came from.
14. Same semantics, not same features: semantics are identical on every driver; features differ and are declared. What a driver or dialect lacks is refused clearly, never imitated silently, and the API is never reduced to the least capable driver.
15. Escape ladder: typed builder, then composed `sql` fragments, then typed raw SQL, then a raw migration. Untyped `sql.raw(text, reason)` is not in this version (B-07). Every step keeps the maximum safety it can (tenancy, parameterisation, dependency tracking) and never silently drops one.
16. The core is runtime-agnostic: no `node:*` imports (enforced in CI), context is passed explicitly (`db.for(...)`), and the package's own API is usable under `erasableSyntaxOnly`. An `AsyncLocalStorage` helper is optional (`okmodel/als`).
17. Target, connection and routing are separate concerns. An operation resolves to one endpoint; the endpoint owns a pool; the pool owns connections. Nothing above the pool sees a URL, a pool or a connection, and the primary is never treated as one more replica (section 3.6, invariants A–K).

### Measuring the internal goal

Understandability — type measurement in CI (D114) on 10-, 50- and 200-table fixtures:

| Measure | Pass condition |
|---|---|
| Instantiations per benchmark query | below a fixed ceiling set from the M0 run |
| Growth with schema size | linear across the three fixtures |
| Check time | below a fixed ceiling set from the M0 run |
| Hover output | flat objects, no internal helper types (snapshot tests) |
| Type errors | every detectable misuse shows an `OKM` code and a plain sentence |

Safety and correctness — also in CI:

| Measure | Pass condition |
|---|---|
| Tenant isolation | the built-in cross-tenant check passes for every table in the test fixtures | `isolation.property` |
| Migration safety | every generated migration in the fixture history passes the linter with zero unreasoned overrides |
| Injection | fuzz tests feeding JSON request bodies into `where`, `select`, `orderBy` and `filters()` never change query structure |

## 3. Config, schema, connect

| File | Responsibility | Placement question |
|---|---|---|
| `okmodel.config.ts` | tooling: CLI, build, migrations | used only by the CLI? |
| `db/schema.ts` | the model | changes a type, a field or data behavior? |
| `db/client.ts` | runtime | varies by environment or at runtime? |

### 3.1 `okmodel.config.ts`

```ts no-check="queries and lint are not fields of defineConfig"
// okmodel.config.ts
import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./db/schema.ts",
  migrations: "./migrations",
  queries: "./db/queries",
  database: process.env.DATABASE_URL,   // one target named "default"; direct connection, not a pooler
  roles: { migration: "app_owner", app: "app_runtime" },   // migrations run as `migration`; the runtime connects as `app`
  lint: { migrations: "strict" },
});
```

**Targets and protection.** `database` is the shorthand for one migration Target named `default`: a string or `{ url, protected: true }`. Several environments use `targets` instead, a map of names to the same shapes (section 19.8):

```ts
import { defineConfig } from "okmodel/migrate";

const production = process.env.PROD_DATABASE_URL;
const staging = process.env.STAGING_DATABASE_URL;
const preview = process.env.PREVIEW_DATABASE_URL;
if (production === undefined || staging === undefined || preview === undefined) {
  throw new Error("database URLs are not set");
}

export default defineConfig({
  schema: "./db/schema.ts",
  targets: {
    production: { url: production, protected: true },
    staging,
    preview,
  },
});
```

With more than one target every command that touches a database needs `--target <name>`; without it the command fails (OKM1853) rather than guessing. A target is always a primary, reached with the migration role. A `protected` target allows read-only commands and `expand` migrations and refuses everything else unless `--allow-protected` is passed (policy table in section 19.7); every command prints the target it acts on. Protection belongs to the target, not to `NODE_ENV` (OKM1850), and never affects the application's runtime connection.

### 3.2 `db/schema.ts`

```ts no-check="names local table files and Register, which this fence does not define"
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { timestamps } from "okmodel/traits";
import { pgTrgm } from "okmodel/pg/pg_trgm";
import { pgvector } from "okmodel/pg/pgvector";
import { users } from "./tables/users.ts";
import { lists } from "./tables/lists.ts";
import { tasks } from "./tables/tasks.ts";
import { countries } from "./tables/countries.ts";

export const appSchema = schema({
  minPostgres: 17,                   // oldest major; omitted means 15
  casing: "snake",
  defaults: { bigint: "string", numeric: "string", time: "temporal" },
  traits: [timestamps()],
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  extensions: [extension("citext"), pgTrgm(), pgvector({ version: ">=0.7" })],
  functions: [touchUpdatedAt],
  triggers: [tasksTouch],
  views: [activeTasks],
  tables: [users, lists, tasks, countries],
});

declare module "okmodel" {
  interface Register { schema: typeof appSchema }
}
```

Relative imports here end in `.ts`, which is what `okm pull` writes. `tsc` with `moduleResolution: bundler` needs `allowImportingTsExtensions` and `noEmit`, or `rewriteRelativeImportExtensions`, which rewrites those specifiers to `.js` in the emit. `okm pull --import-ext js` writes `.js` specifiers for `nodenext`. `--import-ext none` writes no extension. The default is `ts`.

### 3.3 `db/client.ts`

```ts no-check="logger and the tenant registry are not shipped connect options"
import { connect } from "okmodel/pg/postgresjs";
import { appSchema } from "./schema";

export const db = connect(process.env.DATABASE_URL!, {
  schema: appSchema,                 // required: the runtime needs the catalog
  observe: [tracing()],
  logger: console,
  errors: { http: { conflict: 409 } },
  max: 10, ssl: Ssl.require,         // driver-specific, typed
});

connect(existingClient, { schema: appSchema });   // wrap an existing client

await connect(topology({ primary: url, replicas: [r1, r2] }), { schema: appSchema }); // topology, section 15.1
connect(url, { schema: appSchema, tenancy: { registry } });                  // tenant registry, section 9.1 (M5)
```

- On connect: the server is PostgreSQL 15 or newer (OKM1803). PostgreSQL 15 and later; tested on 15 to 19. `minPostgres` is any integer 15 or higher, and the server must satisfy that major (OKM1802). Omitted means 15. `requires: { postgres: ">=17" }` is the same floor and is deprecated. A newer major is accepted and is untested until it appears in the tested list. Dialect match is OKM1801. A database with a row in `pg_subscription` is a logical-replication subscriber, which is not supported: the first call is OKM1957 (`decision:logical-replication-subscribers-are-refused-at-connect`). <!-- proof: tests/subscriber-pg.test.ts -->
- There is no user-facing schema or edition version. The package version is the contract: features exist or not by release, and default changes ship with a later release. `okm upgrade` is unbuilt. There is no such command. The catalog format version is internal and lives in `okm.lock.json`.
- Each `connect()` returns a client typed by its own schema, independent of `Register`.

### 3.4 Multiple schemas

- `connect({ schema })` is the authoritative runtime configuration. `Register` is a TypeScript convenience for inference and defaults only; nothing at runtime reads it.
- Module augmentation applies to the TypeScript program (project) that includes the declaration, not automatically to a whole monorepo.
- Every public type also accepts an explicit schema: `Row<"events", typeof reportsSchema>`, `Client<typeof reportsSchema>`, `TableName<typeof reportsSchema>`. Two `Register` declarations that give `schema` different types are a TypeScript error (TS2717).

Monorepo pattern — a shared package owns the schema and its registration; apps consume it:

```text
packages/db/
  src/tables/*.ts
  src/schema.ts        export const appSchema = schema({...}); declare module "okmodel" { interface Register {...} }
  src/index.ts         export * from "./schema"   (the augmentation ships in the emitted .d.ts)
apps/api/              import { appSchema } from "@app/db"; connect(url, { schema: appSchema })
apps/worker/           same import → same types
apps/reports/          uses reportsSchema with explicit types: Client<typeof reportsSchema>
```

Any project that imports `@app/db` includes the augmentation and gets inference; a project with a different schema uses explicit types.

### 3.5 Defaults: what happens if you write nothing

| Topic | Default | Override |
|---|---|---|
| Validation | a table validates when a field or its `validate` option holds a rule | `{ validate: false }` on the call |
| Tenancy | inherited from the schema strategy | `via`, `global("reason")` |
| Traits | schema default traits apply to every table | `omitDefaults` with a reason |
| Archived rows | hidden from reads | `withArchived()`, `onlyArchived()` |
| `archivable` strategy | `column` | none in M1 |
| `delete` | permanent | never changed by traits |
| Unbounded reads, unfiltered writes | rejected | `.all("reason")` |
| Unknown input keys | refused with OKM1120 (D291) | none |
| Hidden fields | excluded from reads | named in `select` |
| Extensions | none installed; each is declared in `extensions` | add to `extensions` |
| Cancellation | none unless `signal` or `timeout` is given; `connect({ timeouts })` sets ceilings | per call |
| Read routing | automatic across configured replicas; the primary when there are none | `.primary()`, `.replica()`, `routing` |
| Read consistency | session read-your-writes (`routing.consistency: Consistency.session`) | `routing.consistency: Consistency.eventual` |
| Protected target | read-only commands and `expand` allowed | `--allow-protected` |
| Application role privileges | `roles.app` receives default privileges on every managed object | `grants` (M2) |
| Raw SQL | rejected | `sql.raw` with a reason |
| Migration apply | pipeline only | none in production |

### 3.6 Catalog, target, connection, routing

Five different questions, five different places:

| Question | Concept | Lives in |
|---|---|---|
| What exists and how is it defined? | Catalog | `schema()` (namespace, tenancy strategy, namespace template) |
| Which deployment destination? | Target | `defineConfig()` (`database` or named `targets`) for tooling; the tenant registry for tenants |
| How do I reach it? | Connection (topology, endpoints, pools) | `connect()` |
| Where does this operation go? | Routing | `connect()` policy (`routing`) plus per-call constraints (`.primary()`, `.replica()`) |
| Where may schema changes be applied? | Migration authority | `defineConfig()` with the migration role; primaries only |

`Catalog ≠ Target ≠ Connection`, `Tenant registry ≠ Connection`, `Routing ≠ Migration authority`. Connection URLs never appear in `schema()`.

**Vocabulary (normative).** One word means one thing throughout this document:

| Term | Meaning |
|---|---|
| **Target** | A logical deployment destination: a name, a class (`shared` or `tenant`), a protection flag and a catalog namespace binding. Migrations, backfills and the tenant registry work on Targets. A Target is not a connection |
| **Topology** | The endpoints of one Target: exactly one primary and zero or more replicas |
| **Endpoint** | One physical database address with a role (`primary` or `replica`). Owns exactly one pool. Internal; never public API |
| **Pool** | The connections of one endpoint, opened through the adapter |
| **Connection** | One connection in a pool; a transaction reserves one for its whole life |
| **Tenant registry** | Resolves a tenant id to a Target and a Target to its connection configuration (a URL or a topology); it is not a connection |
| **Session** | The topology handle for one `connect()`. The root, `for()`, `unscoped()`, `using()`, and a connection from `reserve()` share one client-wide watermark. A watermark per `for()` client is deferred |

```text
Tenant ─ registry ─► Target ─ resolver ─► Topology ─► Endpoint ─► Pool ─► Connection
Operation ─► Router (role, consistency) ─► Endpoint selection ─► Pool ─► Connection
```

**`connect()` takes one of two shapes for its first argument:** a string (the common case, unchanged) or a `topology({ primary, replicas, routing })` value imported from `okmodel/pg/topology`. A bare `{ primary, replicas }` object is OKM1120. A string or a pool stays synchronous on postgres.js, node-postgres, and Bun.sql. A topology returns a promise. It is the default Target: the shared or control database. The tenant registry is not a connection and is passed as `tenancy: { registry }` (section 9.1). Each shape adds; none changes the meaning of the others.

```ts no-check="three connect shapes, including the M5 tenant registry"
export const db = connect(url, { schema: appSchema });
export const db = await connect(topology({ primary: url, replicas: [r1, r2], routing: { probe: "1s" } }), { schema: appSchema });
export const db = connect(url, { schema: appSchema, tenancy: { registry } });   // M5
```

A topology routes reads. `routing` accepts `probe`, `select`, `fallback`, `consistency`, and `maxLag`. Anything else is OKM1120.

**Invariants.** Each has a named CI test; a rule without one is design intent.

| | Invariant | CI test |
|---|---|---|
| A | Configured replicas automatically participate in eligible read routing | `routing.auto` |
| B | The primary is authoritative and is never merely treated as a replica | `routing.classes` |
| C | Endpoint selection and connection selection are separate concerns | `pool.separation` |
| D | A transaction is bound to one target and one transaction connection | `tx.affinity` |
| E | Read-your-writes is based on the committed WAL position | `consistency.position` |
| F | An explicit replica requirement never silently falls back to the primary | `routing.strict` |
| G | The tenant registry resolves Targets; it is not itself a connection | `target.resolution` |
| H | A Target is a logical destination, not a physical connection: plans and run state hold no connection details | `plan.no-connection` |
| I | `batch()` has the same documented atomicity contract on every driver | `batch.atomic` |
| J | A new Target is provisioned from the current snapshot without replaying history, and equals a fully migrated one | `provision.equivalence` |
| K | One operation is routed once: all its statements run on one endpoint | `routing.once` |

**Namespaces.** Every catalog object carries an explicit namespace. DDL and migration plans are schema-qualified. The SQL the runtime emits for reads and writes names the schema of every table (`decision:every-runtime-statement-names-its-schema`); raw SQL still reads `search_path` (`decision:the-runtime-search-path-is-restored-on-a-reserved-release`). The default namespace is a setting (`schema({ namespace })`, default `public`) that is written into the catalog and the snapshots, never assumed. A PostgreSQL schema is a namespace, not automatically a tenant or a service. OKModel has no `microservice` concept: service boundaries are deployment and ownership boundaries above the catalog.

**Several catalogs on one database.** `schema()` still compiles `public`. `defineConfig({ namespace })` places that catalog into its Postgres schema and stores `okm_meta`, `okm_history`, and `okm_backfill` there, so two catalogs on one database keep separate namespaces, ownership, and history (D277). `connect()` reads `okm_meta` and `okm_history` in that namespace. `okm build` writes `.okm/namespace` when the name is not `public`. A missing file keeps the unqualified `public` query. When the file names another schema and the caller passes no `searchPath`, `connect()` opens every connection with `search_path` set to that schema, the path `okm migrate apply` sets for it. A `searchPath` the caller passes is kept as written. The startup check reads `current_setting('search_path')` on the connection it uses and refuses with OKM1804 when the first schema is not the namespace. It does not prove the other connections of a pool. Neon over HTTP keeps no session, so it is OKM1804 for such a catalog. A runtime with no file system reads no `.okm/namespace`, so it opens in `public` and runs no namespace check; it passes `searchPath: '"<namespace>"'` itself. Behind a transaction-mode pooler a client that started with a path sends it back in the same message as the `RESET ALL` of a reserved release. Two layouts are proven, each by two namespace clients on one server connection that interleave a plain write, `tx()`, `batch()`, `with()`, and a read: PgBouncer 1.26.1 with `track_extra_parameters = IntervalStyle,search_path` in front of PostgreSQL 18 or 19, and one pooled database per namespace whose `connect_query` sets the path, on 15, 17, 18, and 19. <!-- proof: tests/pooler-search-path-pg.test.ts, tests/pooler-namespace-pg.test.ts --> PostgreSQL 18 or later without tracking, and PostgreSQL 15 to 17 with a shared pooled database, are not covered. A database with no `okm_meta` in the namespace still plans and skips the check (D283). `external(users)` marks a table another catalog owns. The table keeps the namespace and name from that catalog's snapshot, SQL is schema-qualified, and a plan never creates, alters, or drops it. A managed table in the same database may reference it. `defineConfig({ external: ["./identity.okm.json"] })` names one snapshot path per owning catalog. `okm catalog export [--json] [--out <file>]` writes that snapshot from the schema source. `catalogHash` is the physical identity. `logical` is `namespace`, `name`, and `format`, and it is not that hash (R5). The file has no function and no connection URL. `okm check` and `okm migrate verify` verify each external table against the snapshot and the database when `external` names at least one file. A `withOwner` mark with no snapshot list stays hands-off and is not OKM1841. A stale or missing snapshot is OKM1841. A foreign key across catalogs is allowed only inside one database; another database is OKM1842. `okm check` lists that key as a `coupling` warning. Keys, relations, codecs, defaults, client id rules, and a sync API are not in the snapshot (R1).

**Programmatic schema API.** `describe(schema)` and `buildCatalog(description)` are exports of `okmodel/migrate` (D26, D284, D300). `describe` returns JSON: `logical` is `namespace`, `name`, and `format`; `catalog` is the catalog document; `minPostgres` is the lowest major that supports every feature the schema uses (the project floor when omitted, raised by an explicit `uuidv7()` or by `schema({ minPostgres })`); and `extensions` is each required extension with the reason it is needed (declaration, column, index, or function). `logical` stays `public`, the namespace `schema()` compiles, when `defineConfig({ namespace })` places the catalog. The catalog hash changes with that placement. `buildCatalog(JSON.parse(JSON.stringify(describe(schema))))` has the same catalog hash as `schema().catalog`. The description has no functions. Codecs and client generators stay on the schema. `okm doctor` and `okm check` compare the connected server to `minPostgres` and `extensions` (OKM1802 / OKM1803, OKM1811). On `okm check`, the major is checked before author drift and extensions after it. An extension an applied or pending migration creates is not refused as a missing install; when the package is not on the server, OKM1811 points at `okm migrate apply`. Several targets and no `--target` print that server checks were skipped.

## 4. Dialects and capabilities

```ts no-check="okmodel/sqlite, okmodel/mysql, and okmodel/sql are not packages in this version"
import { table, t } from "okmodel/pg";
import { table, t } from "okmodel/mysql";
import { table, t } from "okmodel/sqlite";
import { table, t } from "okmodel/sql";   // common subset
```

| Layer | Declared by | Checked by |
|---|---|---|
| Dialect | import path | types |
| Engine version | `minPostgres: 17` — the minimum gates features. Omitted means 15. `requires: { postgres: ">=17" }` is deprecated | schema build (OKM1812) + connect (OKM1802). Nothing is gated in types: an explicit `uuidv7()` below 18 fails when the schema is built (OKM1812). A bare `t.id()` stores `gen_random_uuid()` (D262). OKM1110 was retired into OKM1812 (D183, D261) |
| Driver | execution capabilities only: `transactions: "interactive" \| "batch" \| "none"`, `stream`, `listen`, `cancel`. The connected client exposes that frozen object as `client.capabilities`. Atomic `batch` is not a flag: every driver provides it (section 15). `stream` means the driver can open a server cursor. `.stream()` does not read it (section 10, D256). `listen` is a capability flag on the driver contract only; there is no `client.listen` / `db.listen` in this version. Prepared-statement mode is a connect option (`prepared: "named" \| "unnamed" \| "none"`), not a capability flag. Statement describe is `pool.describe` when the driver has it, and is not a flag | `tx()` throws OKM1111 at runtime when `transactions` is not `"interactive"`. `.stream()` is on every driver. Server version is unknown at type-check time, so `tx` is not omitted from the client type |

Dialect and driver are different axes: SQL capabilities (`lateral`, `returning`, `SKIP LOCKED`, generated columns) belong to the dialect and engine version; every driver on one dialect sends the same SQL. Neon over HTTP is `transactions: "batch"` on the same Postgres dialect. Reading WAL positions (`pg_current_wal_insert_lsn()`, `pg_last_wal_replay_lsn()`) is plain SQL, so it is a dialect and engine capability (`replication.position`), not a driver flag.

The capability registry is data: a serialisable manifest per dialect and version, not code. One capability registry drives types, `okm check` and the docs' compatibility table. Every feature is classified `native`, `portable`, `emulated` (works through another mechanism, e.g. partial uniques via generated columns on MySQL) or `unsupported`; `inspect()` shows when emulation is used.

Prepared statements: fingerprints name prepared statements only where the app passes `prepared: named({ max })` from `okmodel/pg/named`; behind poolers in transaction mode (older pgbouncer) leave `prepared` out; `"unnamed"` and `false` are OKM1120; conformance covers each.

Adapters by milestone: M1 `okmodel/pg/postgresjs`, `okmodel/pg/pglite` · M2 `okmodel/pg/pg`, `okmodel/pg/bun`, `okmodel/pg/neon` · M3 `okmodel/mysql/mysql2` · M4 SQLite adapters. The engine order after PostgreSQL is MySQL, MariaDB, then SQLite (`decision:the-engine-order-is-postgresql-mysql-mariadb-sqlite`).

### 4.1 Extensions (Postgres)

**One contract, three sources.** An extension is an `extension()` definition listed in `schema({ extensions })`. Where the definition comes from is the only difference:

| Source | Who writes the definition | Use |
|---|---|---|
| Built-in, by Postgres version (contrib) | okmodel | `import { pgTrgm } from "okmodel/pg/pg_trgm"` |
| Built-in, outside Postgres (pgvector, PostGIS) | okmodel | `import { pgvector } from "okmodel/pg/pgvector"` |
| Developer-provided | the developer, or the author of an npm package (`okmodel-ext-*`) | a project file, or `bun add` and `import` |

**TS is immediate.** Adding a definition to `extensions` makes its types, operators, functions and index methods available as ordinary typed TypeScript, inferred from the definition. There is no code generation for use. The extension's functions return typed SQL fragments, so they compose inside raw `sql` and the other way around.

```ts no-check="expression fragment, not a module"
extensions: [pgTrgm(), pgvector({ version: ">=0.7" })],
find({ where: { name: pgTrgm.similar(q) }, limit: 20 })
```

`pgTrgm.similar` and `pgTrgm.wordSimilar` are where-operators. `distance` and `similarity` are values for `orderBy` and `select`. `headline` projects `ts_headline` for a `matches` query.

**Flow.** Declare in `schema()`; TS works at once; `okm generate` (`okm migrate plan`) produces the SQL; `okm push` (development only) or `okm migrate` applies it. `generate` produces SQL only.

**Built-in support.** Built-in definitions are produced by our own CI by introspecting real Postgres containers for each major version (and images with pgvector and PostGIS), plus a small hand-written naming overlay, and ship as package source. The version registry therefore comes from data, not memory. Users never run this generator.

| Extension | Provides | Milestone |
|---|---|---|
| `citext` | case-insensitive text type | M1 |
| `pg_trgm` | similarity operators, GIN/GiST indexes, `ILIKE` acceleration | M1 |
| `unaccent`, `hstore`, `ltree`, `btree_gist`, `btree_gin`, `fuzzystrmatch`, `pgcrypto` | types, operators, functions; `btree_gist` enables `exclude` constraints. `descendants` and `ancestors` walk the parent column (D252). `ltree` is a later index, not that walk | M2 |
| `uuid-ossp` | compatibility only (core provides uuid functions) | declare-only |
| `vector` (pgvector) | `vector` and `halfvec` columns, `vector.distance`, `vector.within`, and `vector.nearest`, `hnsw` and `ivfflat` indexes | M2 |
| PostGIS | `geometry`, `geography`, GiST indexes, basic spatial operators; separate `okmodel/pg/postgis` | M3 |
| Any other server extension | `extension("name")` without a definition: full lifecycle, no typed API; use `sql` | M1 |

TimescaleDB, ParadeDB and pg_partman add catalog objects rather than types and are evaluated after 1.0.

**Version awareness.** Definitions read `minPostgres` and the declared extension version. A feature the declared versions lack (`halfvec` below pgvector 0.7, an explicit `uuidv7()` below Postgres 18) fails at schema build (OKM1812). A generated pack method fails when that method is called, with the same code, and names `minPostgres` (D281). The check is not inside `contribute()`. A bare `t.id()` stores `gen_random_uuid()` and is not that feature (D262). The message names the feature, the major it needs, and `minPostgres`. When the floor is omitted, `okm migrate apply` and `okm push` check the connected server before the first statement: a migration that sets a `default uuidv7()` on a server below 18 without a `uuidv7()` function stops with OKM1812 and nothing is created (D185). Nothing is checked in `connect()`. `requires: { postgres: ">=17" }` is the same floor and is deprecated (D261). Core features are never gated behind an extension.

**Lifecycle through migrations.**

| Change | SQL | Class |
|---|---|---|
| add | `CREATE EXTENSION ... VERSION ... SCHEMA ...` | expand |
| raise `version` | `ALTER EXTENSION ... UPDATE TO ...`; an offline plan marks the step `path-unverified`, and apply checks `pg_extension_update_paths` before any statement | expand |
| move schema | `ALTER EXTENSION ... SET SCHEMA` (relocatable only; a non-relocatable extension is refused at planning, OKM1814) | contract |
| remove | `DROP EXTENSION`, never `CASCADE`; refused by the linter while a column or index depends on it | contract |
| lower `version` | not supported by Postgres | refused (OKM1814) |

Objects that belong to an extension (found through `pg_depend` deptype `e`) are excluded from introspection: never loaded, never diffed. The extension version is unpinned by default: the installed version is recorded for information and drift ignores it unless the declaration pins one (D118). `CREATE EXTENSION` runs from the migration role only; the application never installs anything. `okm migrate plan` stays offline: an upgrade step is marked `path-unverified`. `okm migrate apply` checks `pg_available_extensions` and, for an upgrade, `pg_extension_update_paths`, before any statement (OKM1811, OKM1814). Object names are schema-qualified; nothing depends on `search_path`.

`index(column.ops(trgm.ops.gin)).using("gin")` and `index(column.ops(trgm.ops.gist)).using("gist")` store `using gin ("column" gin_trgm_ops)` and `using gist ("column" gist_trgm_ops)` on the catalog index. The plan emits that tail. Introspection reads the same tail back, so a second plan does not drift.

**Runtime settings** (`hnsw.ef_search`, `pg_trgm.similarity_threshold`) are session settings. An app declares one with `sessionSettings` and sets it for a call with `db.with({ efSearch: 100 })`. Distance is `vector.distance`, `vector.within`, and `vector.nearest` with metric `cosine`, `l2`, or `ip`. `vector.cosine`, per-query `efSearch`, `probes`, and `sparsevec` are not in 0.12.

**Safety.** An extension adds types, operators, functions and index methods only. It cannot alter queries or read data; its SQL is tagged, so injection rules apply; final safety verification runs after every contribution. A definition used twice fails at build (OKM1813). `okm ext list`, `okm ext verify`, `okm ext scaffold`, and `okm ext test` talk to the connected server. All four are read-only, including on a protected target. `okm ext test <file>` checks every declared type, operator, function, and index method against that server and exits non-zero with the mismatches listed. A declared version the server does not meet is OKM1812.

**Own definitions.** A developer writes `extension("acme_geo", { requires, provides: { types, operators, indexMethods, functions, triggers, views } })`. Functions, triggers and views are first-class catalog objects (section 5.7), owned by the extension as `external`. Forward-only SQL bundles do not exist; `okm migrate new --sql` is unbuilt. There is no such command. Raw SQL in a migration file is the escape hatch.

**Extension without a definition.** `okm ext scaffold <name>` reads the connected server's catalog (`pg_depend`, `pg_type`, `pg_proc`, `pg_operator`, `pg_settings`) and prints a starting definition that the developer owns and edits. It writes a file only when `--out` is given, and it never overwrites an existing file. The hand pack is `okmodel/pg/pgvector` (D358). The generated contrib table still omits `vector`: the CI images do not ship pgvector (D281).

**Search languages.** `searchLanguage(name, { copy, mapping?, comment? })` from `okmodel/pg/search` declares a text search configuration, and `schema({ searchLanguages })` lists it (`decision:a-search-configuration-is-declared-and-readers-rebuilt`). `copy` names the shipped configuration whose mapping it starts from. `mapping` is by token of the default parser, one dictionary or a list, and `[]` leaves a token out. `toTsvector`, `matches`, `relevance`, and `search.language` take the value or a string. The plan creates it after extensions and before types and tables, and drops it last, refused while a declared object reads it. A mapping change rebuilds every stored reader. A live configuration that neither the schema nor the last snapshot declares stays.

```ts no-check="declaration fragment"
export const arabicEnglish = searchLanguage("arabic_english", {
  copy: "arabic",
  mapping: { asciiword: "english_stem", asciihword: "english_stem", hword_asciipart: "english_stem" },
});
export const app = schema({ tables: [pages], searchLanguages: [arabicEnglish] });
```

### 4.2 Layers and the driver contract

Dependencies point downward only:

```text
L4 tooling    CLI, migration engine, testing, conformance
L3 runtime    connect(), target resolution, topology, router, pools, sessions, transactions, hookm
L2 adapters   okmodel/pg/postgresjs, okmodel/pg/pglite, ... (implement the Driver contract)
L1 dialects   okmodel/pg, ... (column types, codecs, capability data, compiler, DDL,
              introspection and normalisation, SQLSTATE mapping)
L0 contracts  catalog, identity, hashing, logical query types, Driver and Dialect
              interfaces, error types, capability types
```

- L0 imports nothing above it. An adapter imports only L0 contract types. Dialects never import adapters. Nothing imports L4.
- The catalog compatibility check lives in L0/L1, so the runtime and the migration engine share it without depending on each other.
- Traits and extensions: the mechanism is L0; dialect-specific realisation (`enforce: "trigger"`, pgvector definitions) is L1.
- The import graph is checked in CI (`layers-check`); a violation fails the build.

**Driver contract** (public types in L0; adapters and community drivers implement them, `okm driver test` verifies them):

- `open(config)` returns a `DriverPool` for one endpoint; the runtime opens one per endpoint and never shares a pool between endpoints. Adapters wrap their driver's native pool (postgres.js instance, `pg.Pool`); an embedded driver such as PGlite is a pool of one.
- `DriverPool.execute(text, params, { signal, timeout })` returns `{ rows, count, notices }`; `count` is the affected-row count, `notices` are server-generated messages.
- `DriverPool.batch(statements, { signal, timeout })` is **required** and atomic: all statements commit or none, results in order (section 15, batch contract). It is part of the contract, not a capability.
- `DriverPool.reserve()` returns a dedicated `DriverConnection` (`execute`, `release`); it exists when `transactions: "interactive"` and carries every transaction (connection affinity, section 15.2).
- `DriverPool.stats()` returns `{ size, idle, inflight, waiting }`, a signal for selection strategies. `close()` releases resources.
- Other optional members follow the capability flags of section 4: streaming, `describe`, `cancel`.
- `DriverError`: `{ sqlstate?, constraint?, table?, column?, detail?, cause }`. Each adapter normalises its driver's error into it, because drivers expose these fields differently; the dialect maps `DriverError` to `OkmError` kinds. Drivers never construct `OkmError`.
- Values cross the boundary in the wire representation the dialect declares; codecs live in the dialect. Conformance checks null semantics, timestamps, numeric, bigint, JSON and arrays on every adapter.

## 5. Architecture: catalog and query pipeline

### 5.1 The catalog

- `schema()` produces one deterministic catalog. It is the single source for types, runtime metadata, query compilation, migrations, capability checks, error mapping, diagnostics and tooling.
- The catalog models every database object with one contract (kind, identity, owner, canonical definition, dependencies, provenance; section 5.7). The object family is tables, columns, indexes, constraints, sequences, extensions, views, materialized views, functions, triggers, policies and grants; partitioned tables (range, list, hash), roles and default privileges are part of the family. M0 confirmed the contract for table, column, index, constraint, sequence, extension, view, materialized view, function, trigger, policy, domain, partitioned table, role, grant and default privilege; procedures, aggregates, operators, casts and foreign tables fit the same contract but are not yet checked. Event triggers are catalog objects (D359). Copied partition primary keys and inherited indexes are not catalog objects. The contract is frozen (D116).
- Every object has a stable identity. Constraint and index names are generated deterministically (dialect identifier limits handled with a hash suffix) and stored in the catalog; renaming a field does not silently rename its constraints. Error mapping, migration diffs and introspection rely on these names.
- Ownership is part of the catalog contract from M1, for every object kind (tables, views, materialized views, functions, triggers, grants, extension-owned objects). `managed` (OKModel owns the DDL), `external` (known and queryable, never created, altered, or dropped), and `ignored` (invisible to diffs, plans, and `okm check`). The declaration is `withOwner(table(...), "external" | "ignored")` from `okmodel/pg` (D232). `schema()` does not read the mark, so the startup hash stays the hash `connect()` computes. Tooling stamps the table and the objects that belong to it before it plans. A managed table that becomes `external` or `ignored` stays in the database and the plan has no DDL. Removing the declaration while the stored snapshot still says `managed` drops it. After a snapshot stores `ignored` or `external`, removing the declaration does not drop it. Turning it back to managed plans a difference only when the definition differs. Columns, indexes, constraints, triggers, policies, and sequences that depend on the table follow it.

### 5.2 Query pipeline

```text
API call
  → logical query (tables, fields, relations, filters, ordering, bounds)
  → presets, traits, tenancy, archive visibility, hidden fields (each tagged with its source)
  → final safety verification
  → physical plan (strategy per relation, statement count)
  → dialect SQL + parameters
  → driver
  → decode, projection, hookm
```

- **Final safety verification** runs after every contribution and before planning. It re-checks: tenant predicate on every tenant table touched, guarded fields absent from writes, hidden fields absent from default projections, bounds on reads and to-many includes, filters on writes, archive rules (active set by default, cascade contract), every value parameterised, capability requirements. A violation throws OKM1190 with `violations`: every violated rule in a stable sorted order, each naming the rule and the contribution that caused it (`rule` and `contribution` repeat the first). Caller filters are recorded with provenance `caller` before presets run, so contributions can add predicates but never remove one (D125, D126). Only the explicit escape hatches (`unscoped(reason)`, `.all(reason)`, `.trusted(reason)`, `allow`) pass, and they are recorded in the plan.
- Hookm are read-only in 0.x; nothing outside the pipeline can rewrite a query.

### 5.3 API taxonomy and guarantees

A logical operation is what the caller means; a method is how it is spelled. One method can carry several modes and still be one logical operation.

**Rule for the surface:** a separate method exists only when the **result shape** or the **logical intent** differs. Variants that share both become modes of the same method.

| Layer | Members |
|---|---|
| Core operations | `find`, `insert`, `update`, `delete` |
| Read shapes | `one` (single row or `null`), `page` (items + cursor), `count`, `exists`, `aggregate` |
| Modes | conflict handling and first-or-create on `insert`; cardinality (single target or per-row list) and row locking on `update`; row locking on `find` inside a transaction |
| Lifecycle operations | `delete` (permanent), `archive` and `restore` (only on `archivable` tables) |
| Relationship operations | `sync` |
| Execution primitives | `tx`, `batch` |
| Query modifiers | `.inspect()`, `.sql()`, `.stream()`, `.required()`. `safe(promise)` from `okmodel` settles any promise, a query included; a handle has no `.safe()`. `explain()` is a function on `okmodel/pg` (section 5.4) |
| Routing constraints | `route` on a read, and `db.route("primary" \| "replica")`; routing is otherwise automatic (section 15.1) |

Guarantees are invariants, not a list of methods. A guarantee without a named CI test is design intent, not a guarantee:

| Guarantee | Contract | CI test |
|---|---|---|
| Tenant isolation | every statement on a tenant table carries the tenant predicate; verified by the final safety pass | `isolation.property` |
| Bounded statements | reads and relation loading: the statement count is determined by query shape, never by result cardinality; no lazy loading. Writes may be split by input size or driver limits (chunked inserts), always inside one transaction | `statements.shape` |
| Snapshot reads | a multi-statement read runs in one snapshot. Outside a transaction: a read-only `REPEATABLE READ` transaction. Inside `REPEATABLE READ` or `SERIALIZABLE`: that transaction. Inside `READ COMMITTED`: the planner falls back to a single statement. Every read is one statement (includes, relations, `page` and `aggregate` are lateral joins and subqueries), so the single-statement plan always exists (D183) | `snapshot.consistency` |
| Declared atomicity | each operation and mode states its atomicity and race behavior (table below) | `atomicity.table` |
| Deterministic semantics | the small-API semantics table holds on every driver | `semantics.conformance` |
| Final safety verification | no composition can remove a core invariant except through a named escape hatch with a reason | `safety.property` |
| Routing | operations that require the primary never reach a replica; `route: "replica"` never silently reads the primary; one operation, one endpoint | `routing.property`, `routing.strict`, `routing.once` |
| Session read-your-writes | a read after a committed write in the same session never sees older data, or falls back to the primary | `consistency.position` |
| Batch atomicity | the same all-or-nothing contract on every driver | `batch.atomic` |

M1 ships one physical strategy per dialect (Postgres: single statement with `LATERAL` includes); others can be added without API changes.

| Operation and mode | Atomicity | Statements | Race behavior |
|---|---|---|---|
| `find` with includes | one snapshot | 1 in M1 | — |
| `insert([...])` | all or nothing | 1 per chunk, chunks in one transaction | — |
| `insert` with `onConflict: { update }` | per row | 1 | safe on the named unique |
| `insert` with `onConflict: "return"` | per row | 1–2 | safe on the named unique; returns the existing row. The second statement runs only when the insert returned nothing, so a concurrent insert is visible (D246) |
| `update([...])` per-row list | all or nothing | 1 per chunk | a repeated target is OKM1120; a miss is not an error (D246) |
| `update` with `wait: Wait.skip` | per statement | 1 | rows locked by others are skipped (job queues) |
| `archive` / `restore` | all or nothing | 1 per table in the cascade chain | `restore` fails on unique conflicts |
| `sync` | all or nothing | 2–3 in one transaction | — |
| `batch([...])` | all or nothing on every driver (driver contract, section 15) | n | — |

Mode names above are the current proposal; they are fixed once the semantics table is final.

### 5.4 Inspection

```ts no-check="inspect illustration; scoped is defined in the surrounding section"
import { explain } from "okmodel/pg";

const q = scoped.tasks.pending().find({ include: { list: true }, limit: 50 });

q.inspect()                 // stable, documented structure
q.sql()                     // { text, params }
await explain(scoped.tasks, q) // database EXPLAIN, outside production
```

```text
tasks.find                   fingerprint Q_4F92A1
applied
  preset   pending           completed_at IS NULL
  tenancy  schema.tenancy    tenant_id = $1
  hidden   users.passwordHash excluded
bounds     limit 50; include list (to-one)
strategy   postgres: single statement, lateral include
routing    auto → replica-b (weighted; session position satisfied)
safety     tenant ✓  bounded ✓  parameterised ✓
```

Every rule's provenance includes its source location (`schema.ts:12`), recorded when the table, trait or preset is defined, so the output above can say where each rule came from. In development, repeating one fingerprint many times inside one request context warns with the calling line (N+1 detection without lazy loading).

`inspect()` answers what was asked, what OKModel added and why, and how it will run. The internal IR is not public in 0.x. On a topology client, `inspect().routing.reason` is the same string `onRoute` receives (`auto:<name>`, `constraint:primary`, `constraint:replica`, `fallback:behind`, and the other fallback reasons). The preview does not call `onRoute` and does not move the selector. A string or a pool stays synchronous `single-endpoint`. `explain(table, query)` is section 16. In production it returns `plan: null` and empty `params` and does not send the statement (D268).

### 5.5 Fingerprints

A deterministic hash of the canonical logical query and chosen strategy, excluding parameter values. Used for prepared-statement names, low-cardinality telemetry attributes, slow-query grouping in the dev inspector, and test snapshots. Future modules (caching, performance analysis) build on it.

### 5.6 Value pipeline

- Write: input → transforms → validation → codec encode → database.
- Read: database → codec decode → projection (hidden fields removed) → result.
- Transforms and validation run only for a table that declares a rule, or when the call is not `{ validate: false }`; codecs always run.
- Reusable value types are ordinary constants, no new concept:

```ts no-check="column helper sketch; citext and v are not imported in this fence"
export const email = () => t.citext().validate([v.trim(), v.lowercase(), v.email("email_invalid")]);
export const money = () => t.numeric(12, 2);
```

### 5.7 Database objects

Raw SQL is not a database object. A declared view, function, trigger or grant is represented semantically in the catalog and takes part in identity, ownership, dependency tracking, diffing, planning, introspection, diagnostics and lifecycle like any table. Raw SQL stays an explicit escape hatch (`sql.raw`). `okm migrate new` is unbuilt.

| Kind | Identity |
|---|---|
| table, view, materialized view, sequence, type | `(namespace, name)`; the namespace is static or a template (`tenant_{id}`) |
| column, index, constraint | `(parent, name)`, deterministic names |
| function | `(schema, name, argTypes[])`, so overloads are distinct |
| trigger, policy | `(table, name)` |
| grant | `(role, object, privilege)`, a structured key exempt from the 63-byte rule |
| default privilege | `(forRole, namespace, objectKind, grantee, privilege)` |
| role | `name` (cluster object) |
| extension | `name` |

**Names.** A generated name uses SQL names after `casing` and `sqlName`. A primary key is `{table}_pkey`. A unique is `{table}_{every column}_key`. A foreign key is `{table}_{every referencing column}_fkey`, the PostgreSQL default, so a table created with `UNIQUE (a, b)` adopts with no plan steps when the schema matches. A picklist check uses the SQL column. A named check keeps the author's name. An index is `{table}_{columns}_idx`, unless `.name()` sets the SQL name. A name longer than 63 bytes keeps a 32-bit hash suffix (8 hex characters). The stored name key is not that spelling. Renaming a field keeps the old name until the planner emits `RENAME CONSTRAINT` or `ALTER INDEX … RENAME` (D234).

**Templates in identity.** Snapshots and diffs store the logical identity, including the namespace template, never the concrete tenant names. A migration is therefore written once and resolved to concrete namespaces at execution time (section 19.5).

Every node carries: owner (`managed` / `external` / `ignored`), a canonical definition: the normalised structure, never authoring text (view, materialized view and function bodies are judged by a scratch reprint); its hash drives diff and drift (D117), dependency edges at object or **column** granularity, and provenance (which trait, extension or file contributed it). Each kind declares its operations: create, replace (when compatible), alter, drop, and recreate-with-dependents.

**Views.** SQL with declared columns, verified against a scratch database where dependencies are read from `pg_depend`. Views are read-only in the client. `db.views` keys are the camelCased SQL names: `active_projects` is `db.views.activeProjects`. A materialized view has `refresh()`, which takes no arguments and returns `void`. It runs `REFRESH MATERIALIZED VIEW`, and `CONCURRENTLY` when the view declares `refresh: "concurrently"`. It is a write, so it uses the primary, the statement timeout, and the usual error mapping. A plain view has no `refresh` in its type or at runtime. `refresh()` returns a thenable and does not start the statement until it is awaited. `batch([view.refresh()])` is OKM1121 before any statement. The call reserves the primary and sets `app.unscoped` in that transaction, so the owner sees rows under `FORCE ROW LEVEL SECURITY`. The application role is not the owner: the error is kind `driver` with reason `not_owner`, and the fix says to connect as the migration role. There is no option that refreshes as another role. A populated materialized view is not RLS-protected. The column predicate and OKM1820 are what guard it. A refresh value other than omitted or `"concurrently"` is OKM1120. A refresh is not tenant-scoped: `db.for(...).views.name.refresh()` still refreshes the whole view. The query builder form is `view(name, (q) => q.from(table))` (D271). A column list projects those fields, in that order. `.where(sql`...`)` appends the predicate as written, the same way `query` does. `.tenancy(global("reason"))` is the same opt-out. The install schema is `public` only. `materializedView()` stays SQL plus declared columns. `okm pull` writes the SQL-string form, with the columns and the `pg_get_viewdef` text, not `q.from` (D278). View edges come from `pg_depend`. A view the scratch replay does not create is `unverified`. Casing and `sqlName` apply when the schema is built.

**Materialized views.** `materializedView()` is a separate kind: no `CREATE OR REPLACE`, so a change is drop, create and populate. They own indexes and a `refresh` declaration; `REFRESH ... CONCURRENTLY` needs a unique index (OKM1822). `WITH NO DATA` avoids a long lock at creation; populate is a planned data step shown in the plan. Scheduling refreshes is left to `pg_cron` or the application.

**Functions.** `fn()` declares arguments, return type, language, `volatility`, `parallel` (`"safe"` or `"restricted"`; absent is the server's default) and `dependsOn`. The value `fn()` returns is callable (D271). `slugify(ident("title"))` is a `where` operand. `slugify(ident("title")).as("slug")` is a `select` entry on `find` or `one`: a numeric return is a number, and a boolean return is read as text, as is any other non-numeric return. A string, number, boolean, or null argument is a parameter. `ident` names a field. The wrong number of arguments is OKM1120. A value that cannot be bound is OKM1121. `orderBy` does not accept the call: that union measured one composite type over the ceiling (6,932 against 6,931). That call in `orderBy`, and computed fields, are after M2 (D282). Postgres does not track dependencies inside plpgsql bodies, so plpgsql functions require `dependsOn` (OKM1824); `LANGUAGE sql` with `BEGIN ATOMIC` is inferred. `okm pull` writes `fn()` and `trigger()` from the database (D278). A `BEGIN ATOMIC` body takes its edges from `pg_depend`. A plpgsql or SQL-string body gets `dependsOn` candidates by matching pulled names with the migration SQL lexer. Pull replays the objects on a scratch schema with `check_function_bodies` on. A SQL function whose dependency is missing fails creation there. Creation does not prove a plpgsql body. The report and a comment mark each function `verified` or `candidate-only`. A comment says `unverified` when the scratch run did not create it. `SECURITY DEFINER` requires an explicit `search_path` (OKM1823). The value is a comma-separated list of identifiers, checked when the function is built (OKM1122). `$user` is not an identifier.

**Triggers.** `trigger(name, { on, timing, events, level, when, calls })` in the schema's `triggers` list. Dependencies: the table (and `UPDATE OF` columns) and the function. Traits contribute triggers and functions with provenance (`timestamps({ enforce: "trigger" })`, `auditable()`), and `okm doctor` lists the triggers that affect a table.

**Grants.** With `roles: { migration, app }` the catalog emits `GRANT` and `ALTER DEFAULT PRIVILEGES FOR ROLE <migration role>` for the application role on every managed object, so a new table is reachable without manual steps. `roles.reporting` is an optional third role. It receives `SELECT` on tables, views, and materialized views, `USAGE` on schemas, and default `SELECT` on later tables. It never receives `INSERT`, `UPDATE`, `DELETE`, or `EXECUTE`. A table with a hidden column gets column `SELECT` of the columns that are not hidden. A hidden column is included only when `roles.columns` lists it for that role. A view keeps table `SELECT` unless `roles.columns` lists columns, and then those columns replace it. `roles.columns` is `{ role, on, select?, update? }`. The privilege string is `SELECT(email,status)` or `UPDATE(...)`, columns sorted, no spaces. The grant key stays `(role, object, privilege)` and is exempt from the 63-byte rule. The catalog type does not grow (D116, D232). An `UPDATE` for the reporting role, or a reporting role that is also migration or app, is kind `invalid` with `reason` `reporting_write` or `reporting_distinct`. OKM1825 stays the missing-privilege code. OKM1060 is a column definition, so neither is reused. An unknown column or object is OKM1020. A plan that grants column `SELECT` and not table `SELECT` revokes table `SELECT` first, because default privileges would have granted it. The reporting role is not `BYPASSRLS` and does not own tables, so `rlsTenancy` policies apply to it. Without `app.tenant` it sees no tenant rows. `unscoped()` is the application client's read escape. The reporting role does not receive it. A session that sets `app.unscoped` itself can read every tenant row and still cannot write (section 9.4). Migrations run as the migration role: a login role, or the runner issues `SET ROLE` once at session start, recorded in the run report and never inside a plan. Roles are cluster objects: a role named in `roles` must exist and is `external` by default (checked by `okm doctor`); a declared managed role is created if missing (existence read from `pg_roles`, no `IF NOT EXISTS`), altered in place and never dropped by a plan. `CREATEROLE` is checked in doctor and apply preflight (D119). OKM1825 (a role lacks a privilege on a managed object) is `okm doctor`, and `connect()` when the role cannot read `okm_history`. A check of every grant inside `connect()` is not built: measured at +2,690 minified bytes and +917 gzip on `okmodel/pg/postgresjs`, the same minified increase on the other connect entries, and +2,699 / +941 on the featureless app. Apply grants the application role `SELECT` on `okm_meta` and no other privilege there, on an empty target and again on a database that already has the table (D208, D232). It also grants `SELECT` on `migration_id`, `step_index`, `class`, and `catalog_hash` of `okm_history`, which `connect()` reads when the hashes differ (`decision:connecting-roles-read-four-history-columns`).

**Planning rules.**

| Change | Behavior | Class |
|---|---|---|
| create | dependency order: types and tables, then functions, triggers, views. A declared function that a table calls goes before it, and a function that names a view goes after it (decision:a-plan-follows-the-links-an-author-writes-as-handles) | expand |
| replace, compatible (function with the same signature; view appending columns) | `CREATE OR REPLACE`, flagged "behavior change" in the plan | expand |
| replace, incompatible; change to a column a view depends on | drop dependents in reverse order, alter, recreate (planned by OKModel, never `CASCADE`) | contract |
| drop | reverse dependency order; refused while a dependent remains | contract |

**Tenancy.** A view over tenant tables inherits the classification. If it exposes the tenant key, the tenant predicate is applied to it; otherwise `okm check` fails (OKM1820) unless declared `global("reason")`. Under `rlsTenancy()`, that view is created `WITH (security_invoker = true)` so the invoker's policies apply. PostgreSQL 15 is the floor, and the option exists there. Other strategies omit it. A materialized view does not set it. A populated materialized view is not RLS-protected. The column predicate and OKM1820 are what guard it. `refresh()` sets `app.unscoped` so the owner's `REFRESH` sees the source table under `FORCE ROW LEVEL SECURITY` (D54, D231, D239). `isolation()` reads a tenant view and a materialized view as tenant A after seeding the underlying tables for tenant A and tenant B. It does not insert into the view. A materialized view is refreshed before that read. A global view is skipped and listed with the reason from `global("reason")` (D233).

```ts no-check="fn, trigger, and view depend on tasks from another section"
export const touchUpdatedAt = fn("touch_updated_at", {
  returns: triggerType, language: "plpgsql", volatility: "volatile",
  body: sql`begin new."updatedAt" = now(); return new; end`, dependsOn: [tasks],
});
export const tasksTouch = trigger("tasks_touch", { on: tasks, timing: "before", events: ["update"], level: "row", calls: touchUpdatedAt });
export const activeTasks = view("active_tasks", {
  columns: [{ name: "id", type: "uuid" }, { name: "title", type: "text" }],
  query: sql`select id, title from tasks where archived_at is null`,
});
```

## 6. Tables

### 6.1 Shape

```ts no-check="table sketch; computed and the row rule are not a closed module"
// db/tables/tasks.ts
import { table, t, one, many, index, sql } from "okmodel/pg";
import { v } from "okmodel/validate";
import { archivable } from "okmodel/traits";

export const tasks = table("tasks", {
  id: t.id(),
  ownerId: t.uuid().references("users"),
  listId: t.uuid().references("lists", { onDelete: "cascade" }),
  title: t.varchar(200).validate([v.trim(), v.min(1, "title_required")]),
  status: t.varchar(20).picklist(["draft", "active", "done", "cancelled"]).default("draft"),
  notes: t.text().nullable(),
  dueAt: t.timestamptz().nullable(),
  position: t.integer().default(0),
  completedAt: t.timestamptz().nullable(),
}, {
  validate: [v.rule((r) => !r.completedAt || r.completedAt >= r.createdAt, "completedAt", "completed_before_created")],
  traits: [archivable({ cascade: ["reminders"] })],
  relations: {
    owner: one("users", "ownerId"),
    list: one("lists", "listId"),
    reminders: many("reminders"),
  },
  computed: {
    isOverdue: (c) => sql`${c.dueAt} < now() and ${c.completedAt} is null`,
  },
  indexes: (c) => [index(c.tenantId, c.ownerId, c.dueAt)],
  checks: { positionPositive: (c) => sql`${c.position} >= 0` },
  presets: {
    pending: (q) => q.where({ completedAt: null }),
    ownedBy: (q, userId: string) => q.where({ ownerId: userId }),
    dueWithin: (q, hours: number) => q.where({ dueAt: lte(t.now().plus({ hours })) }),
  },
});
// tenantId (tenancy) and createdAt/updatedAt (schema traits) are added by inheritance
```

### 6.2 Options

| Option | Contains |
|---|---|
| `validate` | a list of row rules from `v`, for rules that compare fields. Per-field rules go on the field with `.validate([...])` |
| `traits`, `omitDefaults` | behavior bundles; opting out of schema traits with a reason |
| `tenancy` | `via("relation.path")` or `global("reason")` |
| `relations` | `one`, `many`, `manyThrough`, `morph`, by table name. `manyThrough("labels", "taskLabels")` is a to-many relation through a declared join table with one foreign key to each side; name `owner` and `target` (join-table fields) when a table has more than one. It works in `include`, in `has` / `none` / `every` and in filters, and the join rows and the targets carry the same tenancy and active-set predicates as any relation. `morph(["tasks", "lists"])` (D255) is a polymorphic to-one on the table that holds `commentableType` and `commentableId`. The type column is text and stores the target's table name. The id column matches each target's single primary-key column. Include is `true` and returns that target's row, or null when the row is missing or the stored type is not in the list, as a flat union discriminated by the type field. `morphMany("comments", "commentable")` on each target is the reverse many and follows `many` for include, limit, order, and `has` / `none` / `every`. `morphTo("commentable", "tasks", id)` sets both columns. One without the other is OKM1121. A type outside the list is OKM1120. An unknown target, a missing column, a key of more than one column, or an id type that does not match is OKM1020, OKM1021, or OKM1022 and names the table and the column. The relation is not a catalog object. `has` / `none` / `every` on the morph, `select` / `where` / `orderBy` / `limit` on that include, a nested morph include, `sync` of a morph, and a tree walk through a morph are OKM1120 |
| `computed` | SQL expressions usable like fields |
| `indexes`, `checks` | database indexes, unique constraints, check constraints |
| `primaryKey` | column names of one primary key, including a composite key |
| `presets` | named, typed query refinements; called as `tasks.pending()`. Names may not collide with a member of that table's own handle (a client method, and `until`, `move`, `archive` and the like on a table that has the feature) or the reserved list (`then`, `lock`, `subscribe`, `stream`, `inspect`, `explain`, `with`, `for`, `as`); collisions fail with OKM1040 at `connect()`, or at `trait()` for the reserved list. A name that is free on that table is allowed. `okm upgrade` is unbuilt and does not rename a preset. Semantics in 6.2.1 |
| `policies` | row policies |
| `reference` | `{ key, rows }`: rows the application requires to exist (roles, statuses). Declarative and idempotent: applied by `migrate apply` and by provisioning as insert-if-missing by key; never updates or deletes; classified `expand` (section 19.6) |
| `renamedFrom`, `sqlName`, `comment` | table rename declaration, naming, docs |

#### 6.2.1 Presets

A preset is `(q, ...args) => q`. The builder `q` has one method, `where`, which adds a predicate; there is no method that removes or replaces one, and the tenant predicate and the active set are not in the builder at all (D125, D126, D180). A table's `presets` and the `presets` of each of its traits (`trait(name, { fields, presets })`) form one set. A trait's presets see the trait's columns; a table's see the table's declared columns.

- **Calling.** `tasks.ownedBy(userId)` returns the table handle with the preset applied, so calls chain: `tasks.pending().ownedBy(userId).find({ limit: 20 })`. Chaining allocates a small list and runs nothing. The preset functions run, in call order, when the statement is planned.
- **Where it applies.** `find`, `one`, `count`, `exists`, `aggregate`, `page`, `descendants` and `ancestors` read through the chain. On a tree read the preset filters the rows that come back and does not cut the walk short. `update`, `delete`, `archive` and `restore` act only on rows the chain selects, including each item of a list `update`. `sync` applies the chain to the parent row only. `insert` ignores the chain.
- **Order.** The planner writes the tenant predicate, then the active set, then the caller's `where`, then each preset's predicates in call order, all joined with AND. A preset cannot see or change what was written before it. A caller's `where` and a preset on the same field both hold.
- **Writes still need a filter.** A preset does not count as the `where` that `update` and `delete` require (OKM1102): pass a `where` or `.all(reason)`. `archive` and `restore` follow the same rule.
- **Names.** A name that is a client method or on the reserved list is a type error in `table()` and `trait()`, and OKM1040 at runtime: in `trait()` when the trait is built, for a table at `connect()` before the first query. A name defined by a table and a trait, or by two traits, is OKM1040 from `schema()`, and its fix names both sources (`table tasks`, `trait flagged`).
- **Contract.** A preset must return the builder it was given; anything else is OKM1121 when the call is planned.
- **Inspection.** `inspect()` lists one `preset` line per call: the name, the fields it filters (never values), the source (`table tasks` or `trait flagged`) and the location where the table was defined. The values are parameters in `sql()`. On a preset read `sql()` and `inspect()` are asynchronous, because the preset code loads when the statement is planned.

### 6.3 References by name

References are plain table-name strings (a generic table-name argument cycles through `Register` and blew up type counts in P12, D132). Table names autocomplete in `Row<"…">`, `Insert<"…">` and `Update<"…">`; with emitted types the emitted file also offers the table-name union to `references` (wired with `okm build`). Validated by the schema at construction and startup: unknown table OKM1020, missing/ambiguous FK OKM1021, FK type mismatch OKM1022, duplicate names OKM1023, unlisted table file OKM1024.

### 6.4 Column types (Postgres)

| Group | Builders |
|---|---|
| Keys | `t.id()` (uuid; default `gen_random_uuid()` (D262), or `{ default: uuidv7 }` for `uuidv7()` on Postgres 18, or `{ default: uuidv4 }` for the same `gen_random_uuid()` (D153), or `{ supplied: true }` when the caller supplies the id), `t.identity()`, `t.uuid()`, `.primaryKey()` on a column, `primaryKey` on the table |
| Integers | `t.smallint()`, `t.integer()`, `t.bigint()` |
| Decimals | `t.numeric(p, s)`, `t.real()`, `t.double()` |
| Text | `t.text()`, `t.varchar(n)`, `t.char(n)`, `t.citext()` |
| Boolean / binary | `t.boolean()`, `t.bytea()` |
| JSON | `t.json<T>()`, `t.jsonb<T>()` |
| Date / time | `t.timestamptz(p?)`, `t.timestamp(p?)`, `t.date()`, `t.time(p?)`, `t.timetz(p?)`, `t.interval(fields?)` |
| Ranges | `t.tstzrange()`, `t.daterange()`, `t.int4range()`, `t.int8range()`, `t.numrange()` |
| Network | `t.inet()`, `t.cidr()`, `t.macaddr()`, `t.macaddr8()` |
| Geometry | `t.point()`, `t.line()` (PostGIS via an extension package) |
| Search / trees | `t.tsvector()`, `t.ltree()` |
| Enums / domains | `t.enum("name", [...])`. `t.domain("name", base, check)` is a catalog type. The column's TypeScript type and codec are the base column's. Adding or changing the check plans `ALTER DOMAIN … ADD CONSTRAINT … NOT VALID`, then `VALIDATE CONSTRAINT`, then drops the previous check. Those statements never use `CASCADE`. Changing the base type is OKM1020 |
| Arrays | `.array()`, `.array({ dims: 2 })` |
| Custom | `t.custom({ sqlType, encode, decode, tsType, accepts? })`. `accepts` names the object kinds the codec takes (`"Object"`, `"Array"`, `"Temporal.Instant"`); without it every object is rejected (OKM1121) |

Modifiers: `.nullable()`, `.default(v)`, `.default(sql`...`)`, `.primaryKey()`, `.unique({ global: "reason" })`, `.references(table, opts)`, `.picklist([...], { check })`, `.generated((columns) => expr, { stored })`, `.guarded()`, `.hidden()`, `.sensitive()`, `.renamedFrom(name)`, `.sqlName()`, `.comment()`, `.validate(rules | schema)`.

A `timestamptz`, `timestamp`, `time`, or `timetz` value keeps microseconds. Precision is 0 through 6, and omitting it keeps the full value. `Temporal.Instant.toString()` with no options is not how to show that value: pass `fractionalSecondDigits` when the display should be shorter. The codecs do not warn.

Date and time columns need a `Temporal` global. Bun and Node 26 have it. Node 22 and 24 need a polyfill assigned before the columns are used:

```ts
import { Temporal } from "temporal-polyfill";

globalThis.Temporal = Temporal;
```

A bare `t.id()` stores `gen_random_uuid()` (D262). `{ default: uuidv4 }` stores the same function. `{ default: uuidv7 }` stores `uuidv7()` and needs Postgres 18 (`minPostgres: 18`): pick it for a large write-heavy table, where time-ordered ids keep the index local. Random ids are the default elsewhere. `t.id()` with either database default, and `t.identity()`, are omitted from insert and update. `t.id({ supplied: true })`, `.primaryKey()`, and a composite `primaryKey` are required on insert (optional when the column already has a default) and omitted from update. A declared floor below Postgres 18 rejects an explicit `uuidv7()` at schema build (OKM1812). The message is `uuidv7() needs PostgreSQL 18 or higher. minPostgres: 18.` With no floor, apply refuses that expression on a server below 18 (D185). `requires.postgres` is deprecated (D261).

**Client defaults and id generators (0.2, D153, D154).** `.default(x)` takes a literal or a client generator (`uuidv4`, `uuidv7`, `okid(...)`, or a function): the client fills the field on insert when it is omitted, nothing enters the database catalog or its hash, and the column has no database default, so a writer that bypasses okmodel must supply the value. `.default(sql`...`)` is the database default. `schema({ tables, defaults: { id } })` sets what a bare `t.id()` means. Omitted, that is `gen_random_uuid()` (D262). `"uuidv7"` stores `uuidv7()` for a large write-heavy table (time-ordered ids, better index locality) and needs Postgres 18 (`minPostgres: 18`). A per-column option wins; `connect({ generators })` replaces a built-in generator for tests. OKID columns are `text` with `COLLATE "C"` so sortable ids order as time. Builder shape (shipped in P19): `t.id({ default: uuidv4 | uuidv7 | okid({ prefix, sortable, length }) })` fills the id in the application; the strings `"uuidv4"`, `"uuidv7"` and `"none"` stay database defaults (`"none"` is column-only, so the insert type requires that id); `okid` and the other generators come from `okmodel/ids`. A literal passed to `.default()` is a database default, a function is a client generator.

**Not in this version.** A builder or option in this table is refused with OKM1120 and the fix names the accepted set. `later` means no 0.x version is assigned yet.

| Builder or option | Version |
|---|---|
| `table({ presets })` | 0.2 |
| `table({ computed })` | declared in `schema({ computed })` (D328); the table option is OKM1120 |
| `table({ policies })` | later |

- Fields are `NOT NULL` unless `.nullable()`.
- A type that names an extension (`citext`, `ltree`) is not installed unless that extension is in `schema({ extensions })`. A list that omits it fails when the catalog is built (OKM1810). Omitting the list leaves the dependency check (OKM1020).
- `serial` types exist only for imports.

### 6.5 Picklists

```ts
import { t } from "okmodel/pg";

export const status = t
  .varchar(20)
  .picklist(["draft", "accepted", "sent", "returned", "cancelled", "archived"])
  .default("draft");
```

- TypeScript type becomes the literal union.
- Database: `CHECK (status IN (...))`; `{ check: false }` keeps the list in types and validation only.
- Adding a value generates `ADD CONSTRAINT … NOT VALID` + `VALIDATE`. **Removing a value needs a replacement, and the replacement never lives in the schema** (D131): the schema lists the current values only. `okm generate` compares with the last snapshot, and for every removed value it needs `--replace <table>.<column>.<old>=<new>` (or `=null` for a nullable column); without it generation fails with OKM1541 and the error's `fix` shows the exact flag. The replacement must be in the new list (no chains). The mapping is written into the generated migration as a `backfill()` step (batched by primary key, resumable), in two parts: **expand** moves the existing rows and keeps the old value allowed by the old constraint (so a release still running can write it); **contract** runs a final sweep, then swaps the constraint (`NOT VALID` + `VALIDATE`). A removal never touches the schema file again, and once the migration is applied the schema stays clean. `t.enum` follows the same rule; its contract step recreates the type (Postgres cannot drop an enum value). Several removed values may map to the same or different replacements.
- Display labels (Arabic, English) belong to the UI, not the schema. User-editable lists are lookup tables with FKs, not picklists.

### 6.6 Codecs

Set in `schema({ defaults })`, override per field: `t.bigint({ as: "number" })`. Omitted, `bigint` and `numeric` read as `"string"` and `time` reads as `"iso"`; `time: "temporal"` needs a `Temporal` global. `schema({ codecs })` is refused. Projects that choose `bigint: "bigint"` use `jsonReplacer` from `okmodel/pg` for responses because `JSON.stringify` throws on BigInt.

### 6.7 Protected fields

| Marker | Effect |
|---|---|
| (default) | unknown keys in input are refused (OKM1120); the message names the key and the table (D291) |
| `.guarded()` | never filled from `insert`/`update` input; set by code with `{ allow: ["field"] }` |
| automatic guards | `t.id()` with a database default and `t.identity()` (omitted from insert and update); a client-generator `t.id()` is omitted from insert unless that insert passes `{ allow: ["id"] }` (D272), and it stays omitted from update; a column `.primaryKey()`, a composite `primaryKey`, and `t.id({ supplied: true })` (supplied on insert, omitted from update); tenant key and trait fields (`createdAt`, `updatedAt`, `archivedAt`, `archiveId`, `version`, `position`) |
| `.hidden()` | excluded from default selects and includes; returned only when named in `select`. `where` and `orderBy` refuse it (OKM1120). `hidden({ filterable: true })` allows those two and still leaves it out of the default row. `filters()` still refuses it (OKM1123). `groupBy`, `sum`, `avg`, `min`, and `max` still refuse it |
| `.sensitive()` | values never appear in logs, error messages, `error.cause`, OpenTelemetry spans, `inspect()` output or fixtures; shown as `[redacted]` even in development. A table with a sensitive column maps driver failures (including postgres.js generic and aborted-connection errors that omit `table` while attaching `parameters` / `args`) to a cause that keeps only safe fields (D291). `includeValues` is the explicit opt-in |

**One concept, four mechanisms: field exposure.** Every field answers four questions:

| Question | Default | Changed by |
|---|---|---|
| Returned by default reads? | yes | `.hidden()` |
| Named in `where` or `orderBy`? | yes | `.hidden()` refuses it (OKM1120). `hidden({ filterable: true })` allows it |
| Filled from external input? | yes | `.guarded()`, and a primary key on update. `t.id()` with a default and `t.identity()` are also omitted from insert |
| Filterable from client input? | no | `tasks.filters({ allow })` |
| Writable by code? | yes | guarded fields need `{ allow }` |
| Values shown in logs, errors, inspection? | parameters only in development inspection; never in fingerprints | `.sensitive()`: always redacted |

### 6.8 Types

```ts no-check="Row, Insert, Update, and Input need a Register augmentation this fence does not include"
import type { Row, Insert, Update, Input } from "okmodel";

type Task = Row<"tasks">;        // excludes hidden fields unless selected
type NewTask = Insert<"tasks">;  // after transforms, guarded fields excluded
type TaskInput = Input<"tasks">; // before transforms
type TaskPatch = Update<"tasks">;
```

Row types are emitted by default into `.okm/types.d.ts` by `okm build` and `okm dev` (config `types: "emitted"` or `"inferred"`, default emitted). `t.jsonb<{ published?: boolean }>()` and `t.json<T>()` keep that type argument in the emitted file. A bare `t.jsonb()` stays `jsonb<unknown>`. The argument is read from the schema source, because the type parameter is erased at runtime (D215, D239). Inferred is the zero-build mode; both give the same shapes (a CI test with `expectTypeOf`). Emitted names derive from table names (`Tasks`, `TasksInsert`, `TasksUpdate`); duplicate table names are rejected at `schema()` construction and by `okm check` (OKM1023), and unknown references are reported at build (OKM1020). M0 measured 0 consumer instantiations for emitted against 53,410 inferred at 200 tables (D120); editor hover is unmeasured, so P12 includes a manual hover and autocomplete check.

## 7. Validation

- **Declared on the field.** `.validate([...])` stores rules from `v` on the field they check. A table validates its writes when a field or the table `validate` option holds a rule. There is no flag, no schema option, and no style option, so a rule you write is never silent. `validation` and `style` are unknown options (OKM1060), and `validate: { field: [...], $row: [...] }` is a value the option does not take (OKM1120).
- **Row rules.** `validate: [v.rule(fn, path, key)]` in the table options. A row rule sees the row after the field transforms.
- **The rule value carries the engine.** A rule from `v` holds the code the core calls. The core never imports `okmodel/validate`, and there is no module registry, no preload, and no missing-import state. A table with no rule loads none of the engine.
- **Rules** run in order. Transforms in a list run before the checks in that list. `v.onInsert()` and `v.onUpdate()` limit a rule, or the rules that follow them. Messages are keys.
- **Derived rules** from the type, once the table validates: length (`too_long`), required (`required`), integer range (`integer_range`), precision (`precision`), picklist (`picklist`), uuid format (`uuid`), JSON shape (`json`). `v.derived()` declares that a table validates and adds nothing else.
- **Standard Schema** is a rule through `v.standard(schema)`, for Zod, Valibot, and ArkType. A bare Standard Schema in `.validate([...])` is OKM1120.
- **The boundary is one function you import.** `validators(app)` from `okmodel/validate` returns, for every table with or without a rule, `insert`, `update`, `row`, and `filters(spec)`. Each has `validate`, `check`, `pick`, `omit`, `strip`, `jsonSchema(target)`, and `~standard`. `update` checks the patch itself, not `{ set }`. `validate` and `check` return promises and throw an unknown key as OKM1120 and a guarded, generated, primary-key, or tenant-key field as OKM1190. The `~standard` call returns those as issues (`unknown_key`, `guarded`, `not_writable`, `primary_key`, `tenant_key`) and is synchronous unless a rule is async. `jsonSchema(target)` defaults to `draft-2020-12` and takes `draft-07` and `openapi-3.0`; any other target is OKM1203. `Infer<typeof shapes.tasks.insert>` is what a passing body is. `tasks.insert`, `tasks.update.validate`, `app.input`, and `app.output` do not exist on the handle or the schema value, so each reads as `undefined`.
- **Route keys.** Each table of `validators(app)` also has `key(...)`, `updateBy(...)`, `insertIn(map)`, and `scope(map)` for a route that carries part of its input in the path (`decision:route-shapes-read-keys-from-path-params`). They read path fields by param name (an object `{ param: column }`) or by column name (a string), coerce the text the way the column reads a body field, and return the columns under their column names. `key` and `updateBy` need one whole unique key among the mapped columns, and every other mapped column must be a foreign key. `insertIn` and `scope` map foreign keys only. `updateBy` returns the key columns and the update fields, `insertIn` the insert fields and the mapped columns. A body cannot set a mapped column (`path_key`). Each shape is a Standard Schema with `jsonSchema(target)` and a frozen `path` of `{ param, column }`; its JSON Schema marks those fields `x-okmodel: { in: "path" }`. A bad mapping throws when written: OKM1104 for columns that are not a unique key, OKM1120 for a column that is not a foreign key or not on the table.
- **At write time:** a table that declares a rule validates insert and update, before the connection is awaited, and a delete does not. `{ validate: false }` on the call skips the rules. A value from `validators(app).tasks.insert.validate` is branded and frozen and skips re-validation. In `batch()` the rules run while the batch plans, before any statement.
- A failed check throws OKM1200, category `input`, with `issues` of `{ path, message }` in column order, then the row rules, and `batchIndex` in a batch. Hidden and sensitive values are not copied into the issue or the message.
- 0.12 retired OKM1030 (the same field validated in two places), OKM1201 (validation without `okmodel/validate` imported), and OKM1202 (reading the input validators of a table with validation off). OKM1204 was retired: a form 0.11 had is an unknown option (OKM1060) or a value an option does not take (OKM1120) (decision:validators-on-the-schema-value-with-json-schema is the 0.11 design, replaced by decision:validation-is-declared-on-the-field-boundary-is-validators).

## 8. Traits

| Trait | Adds | Behavior |
|---|---|---|
| `timestamps()` | `createdAt`, `updatedAt` | set in all lanes; `{ enforce: "trigger" }` adds a DB trigger |
| `archivable(opts?)` | `archivedAt`, `archiveId` (column strategy) | enables `archive()` and `restore()`; reads target the active set by default, `withArchived()` / `onlyArchived()` widen it; uniques become partial unique indexes (`WHERE archived_at IS NULL`; the primary key stays a full constraint; generated-column form on MySQL); `cascade: [...]` names the children archived and restored with the row |
| `versioned()` | `version` | optimistic locking; an ordinary update passes the version it read and the write bumps it; a stale write is category `conflict` and changes nothing; `version: Version.any` with `wait: Wait.skip` and `limit` skips the check, bumps `version`, and returns the claimed rows |
| `sortable(groupBy?)` | `position` | new rows go at the end of the group; `move(id, { before \| after })` renumbers that group; `find` and `page` order by `position` when `orderBy` is omitted |
| `auditable()` | history table | before/after snapshots |

`delete()` always means permanent deletion. `archivable()` adds a capability; it never changes what `delete()` does.

#### Archive contract

- **Strategies.** `archivable({ strategy: "column" })` (default, M1) keeps archived rows in the same table with `archivedAt` and `archiveId`, so migrations apply to them automatically. `strategy: "table"` (moving rows to a shared archive table) is deferred: archived snapshots would keep the table's old shape and break restore after migrations; it ships only once snapshots can follow migrations, with the same public contract.
- **`archiveId` is provenance.** Every `archive()` call creates a new `archiveId` shared by every row it archives, including cascaded children. `archive()` returns `{ count, archiveId }`. `restore()` clears `archivedAt` and `archiveId` and returns `{ count }`. Archive → restore → archive produces two different ids; `archiveId` never identifies a record.
- **Cascade.** Children listed in `cascade` are archived in the same operation with the same `archiveId`. `cascade` names direct children only (tables with a foreign key to this one); a child's own `cascade` list is not followed (D171). `archive()`'s `count` is the targeted table's rows only. `restore` of a row brings back only the rows that carry its `archiveId`; a child archived earlier on its own stays archived. `restore({ archiveId })` restores a whole operation.
- **Unique conflicts.** A restore that would violate a unique now held by an active row fails with the mapped `unique` error naming the key.
- **Parents first.** Restoring a row whose referenced parent is still archived fails (category `input`, naming the parent); restore the parent's operation instead. Same rule for every strategy.
- **Foreign-key contract.** With the column strategy archived rows stay in place, so database FK actions never fire on `archive`. With the table strategy (when it ships), every FK pointing at an archivable table whose delete action is not `RESTRICT`/`NO ACTION` (`CASCADE`, `SET NULL`, `SET DEFAULT`) must be listed in `cascade`, otherwise schema validation fails naming the child table, the FK and its action.
- **Includes.** A to-one include of an archived parent returns `null` unless `withArchived()`; to-many includes exclude archived children.
- **Purge.** `tasks.onlyArchived().delete({ where: { archivedAt: lt(cutoff) } })` permanently deletes archived rows; no separate method.

Project traits: `trait(name, { fields, presets, methods, requires })`, the same API built-ins use.

#### Version contract

- **The column.** `versioned()` adds `version integer not null default 1`. Input cannot set it, including `{ allow }`. An update that names `version` in `set` is OKM1120. An insert that names it is OKM1190. An insert that leaves it out takes the database default. The catalog hash of a schema that calls `versioned()` changes because the column is real. The hash function does not change. A schema that does not call it keeps its hash.
- **The check.** `update` takes `version` beside `where` and `set`, and each item of a per-row list takes its own. The version is the one the caller read. The statement locks the matching rows, and it writes only when every matched row is still at that version. It then sets `version` to `version + 1`, including when `set` uses `inc` or another atomic operator. One statement, so a list is all or nothing. The check is the trait. Raw SQL that updates the row does not check or bump `version`.
- **Check versus bump.** An ordinary update does both: it refuses a row that is not at the version you read, then stores `version + 1`. `version: Version.any` skips the check and still bumps. `conflict` means the write did not happen. It does not say whether the row is stale or deleted. Read it again before retrying.
- **A miss is not a conflict.** A `where` that matches nothing returns `{ count: 0 }`. A matched row at a different version throws `OkmError` category `conflict` (no new error kind) and writes nothing. The message names the fields and the version that was sent, and the fix is to reread and retry. `returning` includes the new version. Without `returning` the result is `{ count }`. A `version: Version.any` claim that matches nothing returns `[]`.
- **What composes.** A per-row list, `returning`, column and composite tenancy, `wait: Wait.skip` with `limit`, and `onConflict: "ignore"` or `{ on, return: true }`. A claim that passes an integer `version` updates rows that are free and still at that version. Locked rows are skipped. A conflict is raised only when nothing was updated and a free row matches at a different version. `version: Version.any` with `wait: Wait.skip` and `limit` skips that check. The statement selects the primary key with `ORDER BY` that key, `LIMIT`, and `FOR UPDATE SKIP LOCKED`, then `UPDATE ... FROM` that set and repeats the caller's predicate, so the lock runs once and the write never changes more than `limit` rows. It sets `version` to `version + 1` and returns those rows, including the new version. A miss is an empty array, not `conflict`. Run it in `READ COMMITTED` (the default). Under `REPEATABLE READ` or `SERIALIZABLE` the same race can raise SQLSTATE 40001 (kind `serialization`) instead of dropping the row. First-or-create does not change the existing row, so it does not bump `version`. A new row starts at 1. Delivery of a claimed row is at least once: the handler has to be idempotent. A hot queue whose heartbeat rewrites the row on a short interval fits a table that is not `versioned()`.
- **What does not.** `onConflict: { on, update }` is OKM1120: an upsert does not check the version you read. `.all()` is OKM1120: one version cannot describe every row. Passing `version` on a table that is not `versioned()` is OKM1120. Omitting `version` on a versioned table is OKM1120. `version: Version.any` without `wait: Wait.skip` and `limit` is OKM1120. An unrecognised version string is OKM1120. A `version` key in `set` is OKM1120. Changing a path-tenancy parent column in the same update is OKM1120. `delete`, `archive`, and `restore` do not check or bump `version`.
- **A queue.** Claim with `version: Version.any`. Heartbeat, complete, and fail fence on `id`, `status: "running"`, and `attempt`, and each passes the `version` from the worker's own last write. Rescue is another `version: Version.any` claim. A job that dies before its first heartbeat has `heartbeatAt` null, so the rescue matches that only when `claimedAt` is already stale, and the rescue writes a new `heartbeatAt` so a second rescuer does not claim the same row. A hot heartbeat belongs on a table that is not `versioned()`.

```ts no-check="queue sketch; jobs, or, inc, and the timestamp values are defined by the caller"
const [job] = await db.jobs.update({
  where: { status: "pending" },
  set: { status: "running", attempt: inc(1), claimedAt, owner },
  limit: 1,
  wait: Wait.skip,
  version: Version.any,
});
if (job === undefined) return;
const [beat] = await db.jobs.update(
  {
    where: { id: job.id, status: "running", attempt: job.attempt },
    set: { heartbeatAt },
    version: job.version,
  },
  { returning: true },
);
if (beat === undefined) return;
await db.jobs.update({
  where: { id: beat.id, status: "running", attempt: beat.attempt },
  set: { status: "done" },
  version: beat.version,
});
await db.jobs.update({
  where: or([
    { status: "running", heartbeatAt: null, claimedAt: lt(staleBefore) },
    { status: "running", heartbeatAt: lt(staleBefore) },
  ]),
  set: { status: "running", attempt: inc(1), claimedAt, heartbeatAt, owner },
  limit: 1,
  wait: Wait.skip,
  version: Version.any,
});
```

#### Position contract

- **The column.** `sortable()` adds `position integer not null` with no default. `sortable("laneId")` splits the order by that column. The column must already exist on the table, and it cannot be `position`. Input cannot set `position` (OKM1190). An insert that omits the group column is OKM1121. New rows are placed at `max(position) + n` inside the group. The advisory lock is one statement, and the insert that reads the max is the next statement in the same transaction, so a row that commits while the lock is waited for is visible. An insert outside `tx()` is still one atomic batch. `version` stays on its default when the table is also `versioned()`.
- **Order.** Positions are dense positive integers, unique per tenant and group. The unique index names the tenant columns itself, because a unique added after the tenancy rewrite is not widened. `via()` is refused at `schema()` (OKM1060): the tenant key is not a column. On an `archivable()` table the index is partial, `WHERE archived_at IS NULL`. Two archived rows may share a position. Active rows may not.
- **`move(id, { before })` or `{ after }`.** Exactly one of `before` or `after`. `id` is the single primary-key column besides the tenant key. The move takes the same advisory lock in its own statement, then renumbers the group: it writes the new positions as negatives, then flips them to positive, so the unique index never sees two rows at the same positive position. The read of the group happens after the lock is held. A missing id is `not_found` and writes nothing. An anchor in another group is OKM1120 and writes nothing. The same id on both sides returns the current position and writes nothing. The result is `{ position }`.
- **Reads.** `find` and `page` order by `position`, then the primary key, when `orderBy` is omitted. An `orderBy` you pass replaces that. `one()` is not reordered.
- **What does not.** Changing the group column is OKM1120. `move` stays in one group. A delete leaves a gap; the next insert uses `max + 1`, and a later `move` compresses the group to `1..n`. A position that is already negative is flipped by the next move in that group: positions stay positive. Adding `position` to a table that already has rows is `add-column-required`, because the column is `NOT NULL` and has no default.

## 9. Tenancy

### 9.1 Concepts and strategies

Ownership is a field and a preset (`ownedBy`). Tenancy is the isolation boundary, defined once by an object from `okmodel/tenancy`:

```ts no-check="tenancy sketch; schema, tasks, and id are defined in other sections"
import { columnTenancy, global } from "okmodel/tenancy";

export const appSchema = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [tasks, countries],
});

const countries = table("countries", { id: id(), name: text() }, { tenancy: global("shared reference data") });
```

`columnTenancy()` carries the column, the widened uniques, the foreign keys, the scope predicate, and `for()` / `unscoped()`. It takes one key. A list of keys is `compositeTenancy()`, imported from the same place, and every key has the same `type: "uuid"`. An object map is not accepted. A table that follows relations uses `via("project.organization")`, also from `okmodel/tenancy`. `rlsTenancy({ key: "tenantId", type: "uuid" })` is that same single key. The column predicate stays on every statement, and the policies in section 9.4 are the backstop. Combining it with `via()` or `compositeTenancy()` is refused when the schema is built. A schema that does not pass `okmodel/tenancy` does not load that code. A column-only import does not load `compositeTenancy`, `via`, or `rlsTenancy` (D229, D231). `schemaPerTenant` and `databasePerTenant` are separate objects in the same subpath later.

| Strategy | Isolation |
|---|---|
| `column` | filter on the key; inserts fill it from context |
| `path` (`tenancy: via("project.organization")`) | `EXISTS` along the path; inserts verify the parent's tenant |
| `composite` (`compositeTenancy({ key: ["organizationId", "workspaceId"], type: "uuid" })`) | all keys together, in that order |
| `rls` (pg) | database-enforced policies (9.4) |
| `schemaPerTenant`, `databasePerTenant` | physical isolation |

**Physical strategies.** In `schemaPerTenant` the tenant tables live in the namespace template (`namespace: "tenant_{id}"`, a deterministic string with no code); in `databasePerTenant` the catalog is instantiated once per tenant database. Neither puts connection details in `schema()`. The registry, which knows which tenants exist and where, is deployment data, defined once in a project module and passed to `connect()` as `tenancy: { registry }` and to `defineConfig()` as `tenants`. It resolves a tenant id to a Target and a Target to its connection configuration; it is not a connection (invariant G). Its shape: `list()` returns the Targets, `resolve(id, { role })` returns a URL, a topology or `{ url, protected }` for the `app` or `migration` role, and an optional `create(id)` creates the empty database for database-per-tenant (infrastructure, outside OKModel). The tenant id passes a sanitizer (uuid hex or `[a-z0-9_]`) before it enters an identifier (a failing id is OKM1122).

### 9.2 Inheritance and integrity

- Every table is isolated by default; exceptions: `tenancy: via("project.organization")` or `tenancy: global("reason")`. A handwritten `{ via: "..." }` is not a strategy. Schema build rejects it and names `via()` (D229, pre-v1).
- The `column` strategy adds the key to inheriting tables.
- `.unique()` on a tenant table becomes `UNIQUE (tenant_key, …)`; `.unique({ global: "reason" })` opts out. `onConflict.on` names that unique without the tenant key. The conflict target includes the key, in the unique's order, and the inserted row still carries the caller's tenant, so the update cannot land on another tenant's row (D221). Naming the tenant key in `on` is OKM1104.
- Every tenant table's primary key is the declared key plus the tenant key, so two tenants can share an id. The table also has `UNIQUE` on those same columns. Composite foreign keys and `onConflict` target that unique. `archivable()` turns it into a partial unique index, which a primary key cannot be. D234 renamed it. It is not dropped. That unique's name is `{sql table}_{sql columns joined by _}_key`. With casing `snake`, table `tasks`, field `id`, and tenant field `tenantId`, it is `tasks_id_tenant_id_key` on columns `(id, tenant_id)`. The stored name key stays `id_tenantId`. The primary key stays `tasks_pkey`. A column `.unique()` on `title` is `tasks_tenant_id_title_key` on `(tenant_id, title)`, and its stored name key stays `title`. A foreign key is `{sql table}_{every referencing column}_fkey`, so `orgId` is `tasks_org_id_tenant_id_fkey`. A picklist check uses the SQL column. A named check keeps the author's name. An index uses SQL names (`tasks_tenant_id_title_idx`). `archivable()` turns the unique into a partial unique index named with those SQL names (`tasks_id_tenant_id_idx`). A name longer than 63 bytes keeps a 32-bit hash suffix (8 hex characters). `renamedFrom` on the table or on a field plans `RENAME CONSTRAINT` to the name compiled from the current SQL columns. It does not drop the unique. A catalog from before this spelling plans only those renames, and the next plan is empty (D234, which supersedes the TypeScript-name formula in D223; D168, D194). FKs between tenant tables are composite, so no row can reference another tenant's row, even through raw SQL.
- Indexes on a tenant table lead with the tenant key (D306). `indexes` on `columnTenancy()`, `compositeTenancy()`, and `rlsTenancy()` defaults to true and prepends that key. `tenantIndexes: false` on the table turns it off for that table. `tenantIndexes` on a global table is OKM1060. `tenantIndexes`, `index().global()`, and `index().scoped()` in a schema with no tenancy are OKM1060. `.global("reason")` opts one index out (the reason is required; an empty reason is OKM1060) and `.scoped()` opts one index in. The nearest level wins. An index that already names the key is not prepended twice: the key moves to the front. Two indexes that share a name after that are OKM1023 and the message names both declarations. Composite tenancy prepends the first key on an ordinary index and every key on a unique index. A `using …` tail is the index body and is not rewritten. OKM1706 for that index names index().global("reason"), which is the option that works. Putting the key first does not prefix it. A unique index includes every key, so it is unique per tenant and two tenants may share a value. The resolved columns are what the catalog, `okm generate`, and `describe()` store. OKM1706 stays when prefixing is off for that index and it does not already lead with the key. A path table gets an index on the foreign key the path uses, and a missing handle is the same code. An existing table whose index columns change is planned as `CREATE INDEX CONCURRENTLY` for the new index, then `DROP INDEX CONCURRENTLY` for the old one. That is not a blocking rebuild. A project whose indexes already lead with the key sees no migration.
- Changing the tenant key in `update` is refused (OKM1704). Composite tenancy refuses any of the keys. A global table referencing a tenant table is flagged (OKM1705).
- Composite tenancy uses every key, in declaration order. The primary key is the declared key plus those keys. The extra `UNIQUE` uses the same SQL-column formula, so `id` with `organizationId` and `workspaceId` and casing `snake` is `{table}_id_organization_id_workspace_id_key`. `.unique()` becomes `UNIQUE (every tenant key, column)`. `onConflict` includes every key (D221). Foreign keys between tenant tables include every key.
- A path is `via("project.organization")`, resolved when the schema is built, to at most three existing to-one relations. A fourth hop, a missing relation, a cycle, or a path that does not end at a tenant table is OKM1705. Reads and writes add `EXISTS` along the path. An insert checks the parent in that same statement. Every update that sets the path column checks the new parent in that same statement with `FOR SHARE` on the tenant row: a list update changes nothing when any new parent fails, and `{ where, set }` changes nothing when its new parent fails. A parent in another tenant, a missing parent, or a parent deleted while the statement waits is OKM1705, and the row stays on its old parent. A filter that matches no row returns a count of 0. `batch()` refuses the update before it runs (OKM1705); `tx()` is the verified form. `onConflict` on a path table is OKM1120. Archive and restore do not set the path column. `archivable()` on the table a path ends on is OKM1705 when the schema is built, and the fix names that table. A path child can be archivable. The table a path ends on gains `UNIQUE` on its declared primary key and not on a tenant column, so the child can reference that key. Two tenants cannot share that id. Column or composite tenancy is the choice when they must. `unscoped(reason)` still skips the predicate and records the reason (D228, D229).
- Adding tenancy to an existing project requires a backfill migration before the key becomes `NOT NULL`.
- Resolving the tenant from a request is the application's job.

### 9.3 Context client

```ts no-check="scope illustration; db and session are defined in other sections"
import { columnTenancy, compositeTenancy, via } from "okmodel/tenancy";

const scoped = db.for({ tenantId: session.tenantId });
await scoped.tasks.find({ limit: 20 });
const workspace = db.for({ organizationId, workspaceId });
db.tasks;                                           // type error OKM1701
db.unscoped("nightly report across tenants").tasks.count();
db.countries.find({ limit: 300 });                  // global tables on the root client
```

A composite scope passes every key. `compositeTenancy()` is that scope. A missing key or an extra key is a type error and OKM1701 at runtime. One key still passes `{ tenantId }`. A path table uses the same `for()` as the tenant table it reaches. `via("project.organization")` is the table option, not a second scope (D229).

### 9.4 `rls` strategy hardening

`rlsTenancy({ key: "tenantId", type: "uuid" })` from `okmodel/tenancy`. One key. `via()` or `compositeTenancy()` on that schema is refused when the schema is built: combining them is not supported yet.

The column predicate stays on every statement, the same as `columnTenancy()`. Policies are the backstop for a statement that omits the predicate. A query that still carries the tenant predicate uses the tenant-leading index. The policy is a filter on that plan, not a sequential scan.

`okm generate` emits this for every tenant table, and `okm migrate verify` replays it. A `global()` table gets no policy. A schema that does not use `rlsTenancy()` emits none of it, and its catalog hash does not change.

- `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
- One permissive policy for all commands, named `{sql table}_tenant`. `USING` and `WITH CHECK` are the text `pg_get_expr` prints. A lowercase unreserved column stays bare: `(tenant_id = (NULLIF(current_setting('app.tenant'::text, true), ''::text))::uuid)`. Any other column, including a reserved word, is double-quoted: `("tenantId" = (NULLIF(current_setting('app.tenant'::text, true), ''::text))::uuid)`. An unset setting returns no rows. A snake-case `tenant_id` catalog hash does not change (D236).
- A second permissive policy for `SELECT` only, named `{sql table}_unscoped_select`, `USING (current_setting('app.unscoped', true) = 'on')`. `unscoped(reason)` sets that for a read. A write under `unscoped()` is OKM1701. Cross-tenant writes belong to the migration role. Use `for()` to write as one tenant.

Every scoped call runs in a transaction that starts with `select set_config('app.tenant', $1, true)`. The third argument is transaction-local, so a transaction-mode pooler cannot hand the tenant to the next client. A user `tx()` sets it at the start of that transaction, before any savepoint, and sets it again when a later statement's scope differs from the last one set in that transaction. A rolled-back savepoint does not leave the transaction unscoped. A read's transaction is read-only, part of the operation, and follows the operation's routing (section 15.1), so it may run on a replica. After commit, the same connection has no tenant setting.

**Session settings (D312).** `okmodel/session` exports `sessionSettings({ key: { name, type, required? } })`. Types are `text`, `uuid`, `int`, and `bool`. `connect({ schema, session })` adds `db.with({ ...values })`, which returns a typed client: every `required` key is required and the rest are optional. `with()` composes with `for()` and `unscoped()` in any order, and a later `with()` adds to the earlier values. The values are set as the tenant is: one `select set_config($1, $2, true), ...` is the first statement of the transaction the unit runs in, before any savepoint. A nested `tx()` never sets again. A read is `BEGIN READ ONLY` on its routed endpoint, `batch()` starts with the statement, and Neon over HTTP puts it first in the same `transaction([...])` array. `is_local` is always true and there is no session-level option. The values join the scope key (D241), so a statement whose settings differ from the last one set in that transaction sets again before it runs. A name needs a dot, cannot start with `app.tenant` or `app.unscoped`, and cannot be a built-in setting. Each value is checked against its declared type before any statement, an unknown key and a missing required key are refused, and an optional key that is not given is not set. All of that is OKM1709. A policy reads a setting as `NULLIF(current_setting(name, true), '')` before a cast. It does not authenticate. Postgres only: the MySQL family reports scope `session` and SQLite `none` in the capability registry, and both refuse with OKM1860 and the alternative column, composite, or path tenancy.

The role check and the policy check run on the first scoped statement of each endpoint that can serve one, the primary and each replica, before that statement. The result is cached for that endpoint and its generation until the endpoint fails over or its circuit closes again. A policy weakened while that process stays up is noticed on reconnect, not on the next statement (D241). The check is not inside `connect()`. It refuses a superuser, a role with `BYPASSRLS`, or the owner of a tenant table (OKM1707). The message names the endpoint. `reason` is `superuser`, `bypassrls`, or `owner`, in that order. The policy check resolves each tenant table with `to_regclass` on the session search path, then reads `relrowsecurity`, `relforcerowsecurity`, and each policy expression. A mismatch is OKM1708. A schema named after the connected role does not hide the tables. `okm check` compares the same three with the catalog (D231, D238, D241).

Statements of different scopes on one transaction connection run one at a time. Each statement sets `app.tenant` or `app.unscoped` before it runs, so one scope cannot read the other's rows (D241).

A view over tenant tables is created `WITH (security_invoker = true)`. A view under another strategy is unchanged. A view that exposes no tenant key still fails `okm check` (OKM1820).

These policies protect against an application bug that drops the column predicate. They do not protect against code that can run arbitrary SQL as the application role and set `app.tenant` itself. That code is the application role.

The reporting role from section 5.7 is not tenant-safe against its own SQL. It is not `BYPASSRLS` and does not own the tables, so the policies apply to statements that do not set the session variables. With no `app.tenant` it sees no tenant rows. `unscoped()` is not granted to it. The role can still set `app.unscoped` itself and read every tenant row through the select policy. It still cannot write (D232, D238).

## 10. Reading

| Method | Returns | Rule |
|---|---|---|
| `find(opts)` | `Row[]` | `limit` or `.all("reason")` (OKM1101); `distinct: true` needs `select` and keeps one row per different combination of the selected fields, and `orderBy` names selected fields only; `distinct: [fields]` keeps the first row of each key and needs an `orderBy` that starts with those keys; `distinctOn` is OKM1120; neither form takes `include` or `search`, and `page` and `one` refuse them (OKM1120, decision:one-spelling-per-runtime-and-client-idea) |
| `page(opts)` | `{ items, next }` | `limit` is required; `after` takes the previous `next` (`null` on the last page); keyset on `orderBy` with the primary key appended; the cursor is opaque and encodes its order, so a different `orderBy` is OKM1130 |
| `one(opts)` | `Row \| null` | more than one match → `not_unique`, unless `orderBy` is given (then the first row); `.required()` turns `null` into `not_found` |
| `count(opts)`, `exists(opts)` | `number`, `boolean` | |
| `aggregate(opts)` | grouped rows | `where`, `groupBy`, `count: true`, and `select: { name: { sum: "field" } }` (also `avg`, `min`, `max`, and `count: true`); a list such as `sum: ["amount"]` or `countDistinct` is OKM1120, and a distinct count inside `select` is `{ count: "field", distinct: true }`; a result row has the group fields, `count`, and one flat key per select name; `groupBy` needs `limit` or `.all(reason)` (OKM1101); `orderBy` takes `groupBy` fields, a bucket `as` name, `count`, and the `select` names, each as `asc`, `desc`, or `{ dir, nulls }` (D314); `having` (needs `groupBy`) is the `where` predicate form over `count` and the `select` names, with `eq`, `not`, `lt`, `lte`, `gt`, `gte`, `between`, `inList`, `notIn`, `or()`, and the text patterns on a text `min` or `max` (D313); `groupBy` accepts field names and `bucket()` (D247); hidden fields are refused; the tenant and active-set predicates apply as on any read |

Aggregates decode with the source column's codec. `count` is a number. `min` and `max` follow the column. A `sum`, `avg`, or running total over an integer column that reads as a number is refused with OKM1210 when it is outside the safe integer range, the same refusal `max` gives; a string column keeps the exact text. `sum` and `avg` keep the value type of the column: a `numeric` column gives the exact decimal string (the default codec) or a number when the column is `as: "number"`, an `integer` or `double` column gives a number, and a column whose value is neither a string nor a number (`bigint` as `bigint`) is refused with OKM1124. `sum` and `avg` over a `text` column pass the types and fail at runtime with OKM1124.

`find` and `count` take `search` (D250). A string looks in the table's one search column. `{ for, in, match, language }` names the text, the column, how to match, and the language. `in` is required when the table has more than one search column, and the error lists those columns by name. `match` is `natural` (the default), `any-word`, `all-words`, `phrase`, or `advanced`. `any-word` finds rows with at least one of the words and ignores quotes and minus. Every matching row is ranked. The default rank puts a row with more of the words first, and `rank: "cover"` may not. An omitted `language` uses the database default. `find` returns the closest rows first, then the primary key. An `orderBy` you pass replaces that order. `search` combines with `where`, `select`, `include`, and presets. `page` refuses `search` (OKM1120). `one` and `exists` do not take it. The same call written out is `where: { column: matches(q, opts) }` and `orderBy: { column: relevance(q, opts), ...primaryKey }`. Both forms compile to the same SQL.

`bucket(column, unit, { timeZone, as, weekStart? })` groups a `timestamptz` or `date` column (D247). Units are `second`, `minute`, `hour`, `day`, `week`, `month`, `quarter`, and `year`. `as` names the result key. Day, week, month, quarter, and year return `Temporal.PlainDate` (the local date the period starts). Second, minute, and hour return `Temporal.Instant`. A `date` column refuses those three units (OKM1120). A nullable column includes null. A NULL timestamp is one group: the `as` key is present and the value is null. `timeZone` is an IANA name, required on `timestamptz` and refused on `date`. `timestamp` without a zone is refused. `weekStart` is `monday` (the default), `sunday`, or `saturday`, and only with unit `week`. A bad unit, zone, or name is OKM1120 before any SQL. An `as` of `__proto__`, `constructor`, `toString`, or `hasOwnProperty` is OKM1120 (D257). There is still no `having` and no gap filling. Time-zone date helpers (`onDay` and the rest of tool 5) are deferred.

`rowNumber`, `rank`, `denseRank`, and `runningTotal` go in `select` on `find` or `one` (D251). `partitionBy` is the group. Omit it to number the whole result. `orderBy` is required and is the order inside the group. `as` is the result key and must not be a column name. `__proto__`, `constructor`, `toString`, and `hasOwnProperty` are OKM1120 before any SQL (D258). `rowNumber` starts at 1 and gives ties distinct numbers: the primary key is appended inside the window, ascending, for every primary-key field you did not name. `runningTotal` uses that same tie-break, so the running total is stable, and it follows the column's value type the way `sum` does (an integer is a number, a `numeric` column is the decimal string, and a text column is OKM1124). `rank` leaves a tie tied and the next rank skips. `denseRank` leaves a tie tied and the next rank is the next number. Neither appends the primary key, because that would split the tie. A window in `page` is OKM1120 when the call runs. The keyset cursor has no window value to encode. `lag`, `lead`, a frame (`ROWS` or `RANGE`), and the other window functions are not in this version.

Query modifiers apply to any read: `.stream()` (keyset batches on every driver, D256), `.required()`, `.inspect()`, `.sql()`. Settle a read with `safe(...)` from `okmodel`. `explain()` is a function on `okmodel/pg` (section 16).

```ts no-check="read illustration; scoped is defined in the surrounding section"
const task = await scoped.tasks.one({ where: { id } }).required();
const next = await scoped.tasks.one({ where: { listId }, orderBy: { position: "asc" } });
for await (const row of scoped.tasks.find({ where: { listId } }).all("export").stream()) {
  …
}
```

`.stream()` fetches a batch, yields those rows, then fetches the next, until a batch comes back short. The default batch is 1000. `batch` changes it. Each batch is an ordinary query that finishes before the next row is handed out, so `break` does not hold a connection. The order is `orderBy`, then the primary key for every key field you did not name. No `orderBy` is the primary key, ascending. A table with no primary key is OKM1120. `limit` is the total number of rows, not the batch. `.all(reason)` with no `limit` streams the set. `select`, `include`, a preset, tenancy, and the archive set are the same as `page()`. Nullable sort keys follow `page()`: `asc` is nulls last and `desc` is nulls first unless `nulls` is set. `search` is OKM1120. A window in `select` is OKM1120. The keyset cursor has no window value to encode. `one()`, `count()`, and `exists()` are OKM1120: `stream()` reads rows from `find()`.

A row committed while the stream runs can be seen or missed. Run the stream inside `tx({ isolation: "repeatable read" })` to read one snapshot of the primary: `tx()` holds that connection, and every batch uses it. With `connect({ primary, replicas })`, the first batch is routed like a `find` (an automatic read, `route: "primary"`, or `route: "replica"`). Later batches stay on that endpoint. `onRoute` reports them as `stream:<name>`. The stream does not rotate across replicas, and a connection failure does not continue on another target. A client with one endpoint already has one target. `signal` is passed to every batch and stops the stream before the next one. `timeout` is the budget for the whole stream, from the moment iteration starts. On a driver that can cancel, each batch gets the time still left. On a driver that cannot, the budget is checked before each batch, and a batch already running finishes. A server cursor is a later opt-in for a driver where it is cheap. It is not part of 0.7. The postgres.js cursor loop stays unbuilt (D245, D256).

### 10.1 Filters with tagged operators

```ts no-check="filter illustration; scoped, pending, and tomorrow are defined in other sections"
import { eq, lt, lte, gt, between, startsWith, contains, inList, not, has, none, every, or } from "okmodel/pg";

const today = await scoped.tasks.pending().ownedBy(userId).find({
  where: {
    status: inList(["draft", "active"]),
    dueAt: lt(tomorrow),
    isOverdue: false,
    list: has({ name: startsWith("Work") }),
    reminders: has({ sentAt: null }),
    notes: not(null),
  },
  select: ["id", "title", "dueAt"],
  include: { list: { select: ["name"] } },
  orderBy: { dueAt: "asc" },
  limit: 50,
});
```

- A plain value means equality; `null` means `IS NULL`.
- Operators and relation filters are tagged values created by helpers. JSON cannot create them, so request data can never add an operator or traverse a relation. An object is accepted only where the column's codec takes one: Temporal objects for the date and time types, any JSON object or array for json and jsonb, arrays for array columns, `Uint8Array` for bytea, the range, point, line and timetz shapes, and what a `t.custom({ accepts })` codec names. Any other object, including a `Date`, is rejected at runtime (OKM1121) before a statement is sent, on `insert`, `update` `set`, and every `where` operand. In a `where`, a bare object is rejected for every column (its fix names `eq`); `eq(value)` is the equality form for object values (json, jsonb, Temporal, arrays, ranges), and the comparison operators take the codec's objects as their operands. An identifier that fails the rules (length, NUL, control characters, unquoted reserved word) is rejected at runtime (OKM1122). Allowlisting a hidden field in a filter or sort allowlist fails at build (OKM1123). `filters().parse` reads a request object with own-property lookups, so `constructor`, `__proto__`, `toString`, and `hasOwnProperty` are ordinary keys (OKM1123 when they are not allowlisted). A scalar is equality when `eq` is allowed. An object value names an operator the allow type accepts: `eq`, `in` (stored as `inList`), `notIn`, `lt`, `lte`, `gt`, `gte`, `between`, `startsWith`, `endsWith`, `contains`, `like`, `ilike`, `not` (a scalar or null), `containedBy`, `overlaps`, `hasKey`, and `hasAnyKey`. `parse` applies every one of those. `path`, `matches`, `similar`, `wordSimilar`, `or`, `and`, `none`, `every`, and the write operators are not in that type. A relation listed in `relations` becomes `has` over the listed fields, with the same operators. A name that is both a column and a relation is the column. `sort` is a field name from the sort list. A preset's `where` appends (AND) and the preset builder exposes only additive methods, never replacement (D125, D126).
- Field names in `where`, `select`, `orderBy` and `include` are checked against the catalog at runtime (OKM1120). A hidden field in `where` or `orderBy` is the same code. `hidden({ filterable: true })` allows those two.
- `undefined` in a `find` filter means no filter. In `update`, `delete`, `archive`, and `restore`, an empty where is OKM1102, and a key set to `undefined` at any depth is OKM1129, naming the table and the key. The key of an upsert follows the same rule. `.all(reason)` is the only hatch. An empty `or()` branch is OKM1121. A field value is a leaf (D210).
- One logical operation per call (section 5.3). Reads and relation loading: the statement count depends on query shape, never on result cardinality; no lazy loading. Writes may be split by input size or driver limits, within the operation's declared atomicity.
- To-many `include` requires `limit` or `.all("reason")` (OKM1105); hidden fields and archived rows are excluded from includes. `limit` is the first N related rows for each parent, in one lateral join, not N rows in total (D251). `orderBy` is that order. The primary key is appended ascending for every primary-key field you did not name, so a tie stays stable. With no `orderBy`, the related rows follow the primary key. `select`, a nested `include`, and a preset apply. `matches` and `relevance` work in the include's `where` and `orderBy`. `search` stays on `find` and `count`.

#### Operators by column type (0.2)

All are tagged helpers from `okmodel/pg`. The planner picks the SQL from the column type, so one name serves several types, and an operator that does not apply to its column is rejected at compile time and at runtime (OKM1124).

| Helper | Column types | SQL |
|---|---|---|
| `contains(x)` | text: substring (as in 0.1); array, jsonb, range: containment | `@>` |
| `containedBy(x)` | array, jsonb, range | `<@` |
| `overlaps(x)` | array, range | `&&` |
| `hasKey(k)`, `hasAnyKey(ks)` | jsonb | `operator(pg_catalog.?)`, `operator(pg_catalog.?\|)` (the operator forms, which a GIN index on the column serves; the key is a bound parameter) |
| `path(segments, op)` | json, jsonb | `col ->> $1::text` for one key that `#>>` would not read as an array index, `col #>> $1::text[]` for every other path, compared with `op`; the operand type of `op` picks the cast (number to numeric, boolean to boolean, string to text) |
| `matches(q, { match?, language? })` | a column built for search | `@@` with `websearch_to_tsquery` (`natural`, the default; does not throw on ordinary text), `plainto_tsquery` with `&` replaced by `\|` (`any-word`), `plainto_tsquery` (`all-words`), `phraseto_tsquery` (`phrase`), or `to_tsquery` (`advanced`, raw syntax) |
| `relevance(q, { match?, language?, rank? })` | the same column, in `orderBy` | `ts_rank` of that same query, or `ts_rank_cd` when `rank` is `"cover"` |

Atomic write operators (section 11) are `json.set(path, v)`, `arr.append(v)`, `arr.remove(v)`, exported as namespaces (`export * as json`) so each member tree-shakes. Trigram where-operators ship on `okmodel/pg/pg_trgm` (`similar`, `wordSimilar`), and `distance` and `similarity` are values on that same object. Citext comparison is ordinary equality on a `citext` column once `extension("citext")` from `okmodel/ext` is declared. A plain text column is not searched. `matches`, `relevance`, and `search` refuse it and name the columns you can search. `headline(column, matches(q), options?)` projects `ts_headline`. The snippet is not escaped HTML. A helper that fills a search column from text, and keyset pages ordered by relevance, are not in this version.

### 10.2 User-driven filtering

For list endpoints that accept filters from the client:

```ts no-check="filters illustration; tasks and request are defined in other sections"
const taskFilters = tasks.filters({
  allow: { status: ["eq", "in"], dueAt: ["lt", "gt"], title: ["startsWith"] },
  sort: ["dueAt", "createdAt"],
  relations: { list: ["name"] },   // explicit: this relation and only these fields
});

const q = await taskFilters.parse(request.query);   // only allowlisted fields and operators; OkmError "input" otherwise
await scoped.tasks.find({ ...q, limit: 50 });
```

Relations are filterable only when listed with the exact fields allowed (`relations: { list: ["name"] }`), which serves admin panels without opening arbitrary traversal. `parse` turns `{ list: { name: { startsWith: "Work" } } }` into `has`. A field that is not in that list is OKM1123. Hidden fields can never be allowlisted: `filters()` throws OKM1123 when it is called (at module load, not per request). `filters()` is synchronous and cheap; `parse()` is asynchronous because the parser loads on first use (D161, D233).

### 10.3 Composed fragments

`fragment` is the composed `sql` fragment on the escape ladder (rule 15, D266). The check-constraint `sql` tag stays a string builder. A fragment is a tagged operator, compiled on the same lazy path as the other operators. It is a `where` operand on a field, and `.as(name)` puts it in `select` on `find` or `one`. The select value is a number.

```ts no-check="fragment illustration; scoped is defined in the surrounding section"
import { fragment, ident } from "okmodel/pg";

const open = fragment`${ident("status")} = ${"open"}`;
const rows = await scoped.notes.find({
  where: { title: fragment`length(${fragment.column}) > ${3} and ${open}` },
  select: ["id", fragment`length(${ident("title")})`.as("len")],
  limit: 20,
});
```

A string, number, boolean, or null is a parameter. `ident(name)` names the TypeScript field, the same name `where` uses, and the compiler quotes that column (`casing`, `sqlName`). A hidden field is OKM1120. `hidden({ filterable: true })` is allowed in `where` only. An unknown name is OKM1120. `fragment.column` is the where field, already qualified. Another fragment is nested and parenthesized. The literal text cannot include a comment, a semicolon, a `$`, a backslash, or an unbalanced quote or parenthesis, and an interpolation cannot sit inside quotes (OKM1125, D287). Pass a value that needs a backslash as an interpolation. An empty name or a control character in `ident` is OKM1122. The tenant predicate is applied before the fragment and the fragment is parenthesized, so the fragment cannot remove it. `filters()` does not parse a fragment. A select fragment that is not a finite number is OKM1125.

## 11. Writing

| Method | Rule |
|---|---|
| `insert(data \| data[], opts)` | unknown keys refused (OKM1120, names key and table); guarded fields refused; auto-chunked. `onConflict`: `"error"` (default), `"ignore"`, `{ on, update }` (upsert), `{ on, return: true }` (first-or-create). `on` must name a unique constraint (OKM1104). On a tenant table, name it without the tenant key; the target includes the key (D221). A match does not change the existing row. When the insert returns nothing, a second statement reads that row (D246) |
| `update(target, opts)` | target is `{ where, set }` or a list `[{ id \| where, set }]` (per-row values in one statement, chunked like insert). `where` required or `.all("reason")`. The same target twice in one list is OKM1120. A target that matches nothing is not an error; `count` is the rows changed. `wait: Wait.skip` with `limit` claims rows (job queues) |
| `delete({ where }, opts)` | permanent deletion of the matched records. On `archivable` tables it targets the active set unless `withArchived()` / `onlyArchived()` is used |
| `archive({ where }, opts)` | `archivable` tables only; returns `{ count, archiveId }` |
| `restore({ where } \| { archiveId }, opts)` | `archivable` tables only; targets the archived set |
| `sync(id, relation, ids)` | sets a to-many relation to exactly `ids`, in one transaction. Returns `{ added, removed }`. `expect(n)` throws `not_found` when that is not the number of links changed (D252) |

A client-generator `t.id()` stays OKM1190 when the insert supplies `id`, unless `{ allow: ["id"] }`. That call writes the supplied id and does not run the generator for that row. A list row that omits `id` is still generated. The list type adds optional `id` only when `allow` is exactly `["id"]`. A longer list does not open `id`. A database default (`gen_random_uuid()`, `uuidv7()`) stays OKM1190 when `allow` names `id`. The type accepts `allow: ["id"]` on that id. Update does not change the key. A primary key with no client fill, including `.primaryKey().guarded()`, stays refused when named in `allow`. A guarded field that is not the primary key still opens. Inserting the same id again is `unique` (`23505`) unless `onConflict` is set (D272).

```ts no-check="write illustration; scoped, rows, and order are defined in other sections"
await scoped.tags.insert({ name }, { onConflict: { on: "name", return: true } });          // first-or-create
await scoped.stock.insert(rows, { onConflict: { on: ["sku"], update: ["qty"] } });          // upsert
await scoped.tasks.update(order.map((id, i) => ({ id, set: { position: i } })));           // per-row list
const jobs = await db.jobs.update({ where: { status: "pending" }, set: { status: "running" }, limit: 10, wait: Wait.skip });
const { archiveId } = await scoped.tasks.archive({ where: { id } });
await scoped.tasks.restore({ archiveId });
await scoped.tasks.onlyArchived().delete({ where: { archivedAt: lt(retentionCutoff) } });   // purge
```

Atomic operators: `inc(n)`, `json.set(path, v)`, `arr.append(v)`, `arr.remove(v)`. `inc` adds to a number column (`smallint`, `integer`, `bigint`, `numeric`, `real`, `double precision`). A null number stays null. On a `bigint` column that reads as a number (`as: "number"`) the statement checks the total: one outside the safe integer range is OKM1210 and the row stays as it was, the refusal a read of that value gives. A column that is not a number is OKM1124. A per-row list that sets one field with an operator in one row and a plain value, or a different operator, in another is OKM1120. `dec` and `mul` are not in this version. `wait: Wait.skip` needs `limit`. That update changes up to that many matching rows and leaves rows another transaction already holds. The statement is the claim, so it runs inside `tx()` or on its own. A read uses `lock: Lock.update` or `Lock.share` and `wait: Wait.nowait` or `Wait.skip` inside `tx()` (section 15). There is no `findMany`; `find` returns the list. On a `versioned()` table every ordinary update passes `version`, the integer it read, and the write bumps that column in the same statement. `version: Version.any` with `wait: Wait.skip` and `limit` skips the check, bumps `version`, and returns the claimed rows. `inc` still bumps it. A stale row is category `conflict`. `sortable()` does not take a position in `set`; `move(id, { before })` or `{ after }` places the row (section 8).

## 12. Semantics of small APIs

Specified before M1 and tested on every driver through the conformance suite:

| API | Behavior |
|---|---|
| `one()` without `orderBy` | fetches at most 2 rows; 0 → `null` (`not_found` with `.required()`), more than 1 → `not_unique` |
| `one()` with `orderBy` | the first row in that order |
| `inList([])` | matches nothing (compiled to `false`), never a SQL error; `notIn([])` matches everything |
| Statement parameter count | over 65,533 parameters is OKM1126 (`invalid`, not retryable); the ceiling matches postgres.js (refuses at 65,534) so OKM1126 fires first; the limit is for the whole statement (filters, `limit`, values); `inList` and `notIn` on a plain column are one array parameter (`= any($n::type[])`, `<> all(...)`), so they do not count against it; chunk any other long list (D292, B-48) |
| `has()` / `none()` / `every()` | `every()` is true when there are no related rows; `none()` is true when there are none |
| null ordering | `asc` → nulls last, `desc` → nulls first unless `nulls` is set; identical on every dialect (emulated where needed) |
| `startsWith`, `contains`, `endsWith` | literal: `%`, `_` and `\` in the value are escaped; case-sensitive; `iStartsWith`, `iContains`, `iEndsWith` for case-insensitive are not in 0.2 (D176); use `ilike()` with an escaped pattern |
| `like()`, `ilike()` | raw patterns, explicit |
| `null` in `where` | `IS NULL`; `not(null)` → `IS NOT NULL` |
| `update` `set` | `undefined` leaves the field unchanged; `null` sets NULL |
| omitted field on `insert` | the database default applies. Rows in one list may carry different keys: an omitted key or an explicit `undefined` is `DEFAULT` for that row in the same statement, and `null` stays NULL |
| `returning` | rows as stored, after defaults, generated columns and triggers |
| `update` / `delete` result | `{ count }`; `expect: n` throws `not_found` when the count differs |
| `delete` | permanent; active set by default on `archivable` tables; children follow database FK actions |
| `archive` on an already archived row | not matched (targets the active set): `count: 0`; with `expect` → `not_found` |
| `restore` on an active row | not matched (targets the archived set): `count: 0` |
| `restore` unique conflict | an active row now holds the value → the whole operation fails, category `conflict`, `fields()` set |
| `restore` with an archived parent | fails, category `input`, names the parent |
| `archive` / `restore` scope | tenant context applies; many targets allowed; all or nothing; `expect` as for `update` |
| `archive` / `restore` on a non-archivable table | not present in types; a dynamic call fails with OKM1052 |
| cursors | keyset on `orderBy` plus primary key; stable under concurrent inserts; the cursor encodes its order and is rejected if the order changes (OKM1130) |

## 13. Productivity tools

| # | Tool | pg | mysql | sqlite | Milestone |
|---|---|---|---|---|---|
| 1 | Computed fields | later | later | later | later (D282) |
| 2 | Top-N per group in `include` | ✓ | ✓ | ✓ | 0.7 |
| 3 | `has` / `none` / `every` relation filters | ✓ | ✓ | ✓ | M1 |
| 4 | `aggregate` with `bucket(col, unit, { timeZone, as })` | ✓ | ✓ | no timeZone | 0.7 |
| 5 | Time-zone date helpers | deferred | ✓ | partial | later |
| 6 | Bulk insert with chunking | ✓ | ✓ | ✓ | M1 |
| 7 | First-or-create (`insert` conflict mode) | ✓ | ✓ | ✓ | M2 |
| 8 | Per-row `update` list | ✓ | ✓ (8.0.19+) | ✓ (3.33+) | M2 |
| 9 | Atomic operators | ✓ | no arrays | no arrays | M2 |
| 10 | `sync` | ✓ | ✓ | ✓ | M2 |
| 11 | `descendants` / `ancestors` | ✓ | ✓ (8+) | ✓ | M2 |
| 12 | Window helpers | ✓ | ✓ | ✓ | 0.7 |
| 13 | Full-text search | ✓ | ✓ | ✓ | M2 |
| 14 | Row claiming (`update` with `wait: Wait.skip`) | ✓ | ✓ (8+) | — | M2 |
| 15 | Named composable queries | ✓ | ✓ | ✓ | M2 |
| 16 | Views and materialized views, section 5.7 | ✓ | views | views | M1 |

Tool 2 is a to-many `include` with `orderBy` and `limit`: the first N related rows for each parent, one lateral join, with the primary key as the tie-break (D251, section 10). Tool 12 is `rowNumber`, `rank`, `denseRank`, and `runningTotal` in `select` on `find` or `one` (D251, section 10). Tool 13 is `find({ search })` and `count({ search })` (D250, section 10). Tool 15 adds no call: a named query is a preset (section 6.2.1) or a function that returns `find` options.

Tool 11 is `descendants(id, options)` and `ancestors(id, options)` (D252). One recursive statement walks a self-relation. `depth` is how many steps from the starting row. Omit it to walk the whole tree. `self` includes that row. `relation` is required when the table has more than one self-relation. `where`, `select`, and `orderBy` match `find`. `limit` matches `find`: it bounds the rows after that order. No `limit` and no `.all(reason)` takes `limits.find`, or is OKM1101. A `limit` above `limits.max` is OKM1101, and `.all(reason)` reads past it. `depth` does not bound rows. A row already on the path is not entered again, so a cycle returns. A missing id returns no rows, including with `self`. The root has no ancestors. `where` and a preset filter the rows that come back. Tenancy and the active set apply on the start row, on every step, and on the result. There is no `include`. The statement starts with `WITH`, so it runs on the primary.

Tool 10 is `sync(id, relation, ids)` (D252, section 11). One transaction. The first statement locks the parent row. The second adds the missing links and removes the extra ones, and sees links a sync that just committed. A join table gains and loses link rows. A one-to-many sets or clears a nullable foreign key and leaves the related row in place. A link that would have to delete that row is refused (OKM1120). Duplicate ids count once. An id that is not in the related table, or a parent that is not in this table, writes nothing and throws `not_found`. The missing-id message gives the count, not the values. `{ added, removed }` are the related ids whose links changed. `expect(n)` throws `not_found` when `added` plus `removed` is not `n`, after the statements, the same as `update`. Inside `tx()` that throw rolls the transaction back. `sync` is not a batch member.

## 14. Errors

```ts no-check="error illustration; e is a caught value this fence does not create"
const err = OkmError.from(e);   // any thrown value

err.kind        // "unique"
err.category    // "conflict"
err.summary     // "Unique violation on users.email (email_taken)"
err.fields()    // { email: "email_taken" }
err.toHttp()    // { status: 409, body: { code, reason, fields } }
err.log()       // structured, without row values
err.retryable   // false
```

| Category | Kinds | Default status |
|---|---|---|
| `input` | invalid, not_null, check, foreign_key | 422 |
| `conflict` | unique, exclusion, conflict | 409 |
| `not_found` | not_found, not_unique | 404 |
| `forbidden` | forbidden | 403 |
| `transient` | serialization, deadlock, lock_timeout, timeout, cancelled, unavailable | 503 (retryable, except `cancelled`) |
| `internal` | schema_drift, driver, read_only, outcome_unknown | 500 |

`outcome_unknown` (OKM1401) means a commit or batch was sent and its result never arrived, so the write may or may not have happened; it is never retried automatically (`retryable: false`) and its `fix` says to check by an idempotency key. `OkmError` also carries `fix` (a structured, applicable suggestion, for people and coding agents) and, for unknown tables, fields, presets and options, a nearest-name hint ("did you mean `dueAt`?"). Every OKM code has a documentation page (cause, fix, example) generated from the error registry.

```ts no-check="safe result illustration; scoped, input, and e are defined in other sections"
const r = await safe(scoped.users.insert(input));
if (!r.ok) return r.error.match({
  input:    (e) => form(e.fields()),
  conflict: (e) => form(e.fields()),
  _:        (e) => e.toHttp(),
});

if (OkmError.is(e, "unique", "users")) { /* e.columns typed to users */ }
```

- Row values never enter errors unless `connect({ errors: { includeValues: true } })` (development).
- Statuses are overridable in `connect()`; categories grow only when real use shows a need.
- Per-operation narrowing of possible categories is kept only if it passes the type budget (M0 spike).

Code ranges: OKM1000 schema · 1100 queries and capabilities · 1200 validation · 1300 mapped database errors · 1400 transactions · 1500 migrations · 1600 typed SQL · 1700 tenancy and policies · 1800 drivers and versions · 1900 CLI. `okm doctor <code>` explains any code.

## 15. Transactions and batches

```ts no-check="transaction illustration; scoped, listId, and id are defined in other sections"
await scoped.tx({ isolation: "serializable", retry: 3, timeout: 5_000 }, async (t) => {
  const list = await t.lists.insert({ name: "Inbox" });
  await t.tasks.insert({ listId: list.id, title: "Welcome" });
  t.afterCommit(() => sendWelcomeEmail(list.id));
});

await scoped.batch([
  scoped.tasks.insert({ listId, title: "A" }),
  scoped.tasks.update({ where: { id }, set: { position: 2 } }),
]);
```

- Every `timeout` is a number of milliseconds, in `tx()` options, in a call, and in `connect({ timeouts })` (D181). The `tx()` timeout covers the whole transaction, retries included. A nested `tx()` takes no options (OKM1121): isolation, onLostCommit, retry, timeout and signal belong to the outermost one.
- Row locks on reads: `find({ lock: Lock.update, wait: Wait.skip })` or `Lock.share` and `Wait.nowait` inside `tx()` only (OKM1830 outside one). `wait: Wait.skip` leaves out rows another transaction holds. On `update`, `wait: Wait.skip` with `limit` claims rows (section 11). `t.advisoryLock(key)` takes a transaction-level advisory lock.
- `connect({ timeouts })` keys: `acquire` (waiting for a connection), `statement`, `transaction`, `idleInTransaction`. Cancelling a call inside `tx()` fails the transaction and rolls it back; cancelling after completion has no effect. Server notices reach `hookm.onNotice`.
- Every timeout (statement, transaction, batch) is kind `timeout`; `cancelled` arises only from the caller's `signal` and is never retried (D124).
- Cancellation and timeouts: every operation accepts `{ signal, timeout }`; an aborted call cancels the statement where the driver has `cancel`, and fails as kind `cancelled` (category `transient`, never retried). `connect({ timeouts })` sets ceilings. Bun.sql and PGlite throw OKM1120 (kind `invalid`, message `timeout`) when a positive `timeout` is passed. They cannot cancel a statement that is already running (D224, D239).
- `tx()` exists only on drivers with `transactions: "interactive"`; `batch()` exists on every driver and is atomic (batch contract below).
- A transaction is bound to the primary and to one reserved connection for its whole life (section 15.2). Nested `tx()` become savepoints on the same connection; context is preserved.
- A scope ends before its client does. The transaction, and each nested `tx()`, refuses `execute`, `batch`, `stream`, `notify`, `advisoryLock`, `afterCommit` and a new nested `tx()` on its client from the moment its callback returns or throws, before `COMMIT`, `ROLLBACK`, `RELEASE SAVEPOINT` or `ROLLBACK TO SAVEPOINT` is sent, and for good after (kind `driver`, `The transaction has finished…`). A statement already handed to the driver stays in the scope: the scope waits for it before it ends, and a callback that returned fails with its error. The enclosing client keeps working while and after a nested scope ends. `decision:a-tx-scope-refuses-statements-from-the-moment-it-ends` <!-- proof: tests/tx-ending-pg.test.ts -->
- A scope that ends in failure waits only for the statements already handed to the driver, not for a nested scope whose callback is still running. `ROLLBACK` and `ROLLBACK TO SAVEPOINT` are sent without that wait, so a sibling nested `tx()` callback holds neither the connection nor a row lock of the transaction that is rolling back. A scope that ends in success (`COMMIT`, `RELEASE SAVEPOINT`) waits for both. A nested scope that ends after its enclosing scope began to roll back sends no `RELEASE SAVEPOINT` and no `ROLLBACK TO SAVEPOINT`, because the connection may serve another caller by then: a statement on its client, and its own end, are refused with the same finished refusal. `decision:a-failed-tx-waits-for-statements-not-for-nested-scopes` <!-- proof: tests/tx-nested-ending-pg.test.ts -->
- A nested `tx()` that rolls back undoes every statement sent on the connection since its `SAVEPOINT`, and one scope's statements can run inside another's savepoint when the enclosing client is used while a nested `tx()` is open. Each statement keeps the scope of the client it was issued on, through every tenant and setting wrapper. When a savepoint rolls back, every scope outside it that ran a statement while it was open, and every savepoint opened after it that is not under it, fails: its `tx()` rejects and rolls back (the outermost transaction rolls back when the failure reaches it) instead of committing part of its work. The error is OKM1956: `A nested tx() rolled back while statements from its enclosing transaction ran beside it. Those statements ran inside the nested savepoint and were undone with it, so this transaction was rolled back instead of committing part of its work.` Its fix is to await the nested `tx()` before using the enclosing client, or to issue the statement on the client the nested callback received. `SAVEPOINT` is sent after the statements already handed to the driver have finished, so none reaches the wire behind it; code that awaits each call never waits. A savepoint that an older sibling's `RELEASE` already released sends no `RELEASE` of its own, and when it fails it fails its parent, because its writes cannot be undone any more. A nested `tx()` awaited before the enclosing client is used again is not affected. `decision:a-nested-rollback-fails-the-scopes-it-undid` <!-- proof: tests/tx-nested-rollback-pg.test.ts -->
- Retry only on `transient` errors and only when declared; `outcome_unknown` is never retried.

**Batch contract.** `batch(ops)` runs the operations as one atomic unit on the primary.

- `batch` takes writes only (`insert`, `update`, `delete`, `archive`, `restore`); a read in the list is OKM1121 (D181), and so is a `restore` and any write that carries `expect` (D183): their checks need the result of the statement, so use `tx()` for them. All commit or none does; results come back in the order given. Operations are independent: none consumes another's result (use `tx()` for that).
- The guarantee is part of the Driver contract, not a capability: `DriverPool.batch` is a required member and an adapter that cannot provide exactly this guarantee is not an OKModel driver (`okm driver test` fails). Interactive drivers implement it as `BEGIN … COMMIT` on a reserved connection; batch-mode drivers use their native atomic call (Neon HTTP transaction, D1 `batch`). `tx()` is the only difference between the two, and it is gated by the `transactions` flag.
- A failing statement rolls the whole batch back; the error is the mapped database error and carries `batchIndex`, a `number`, or `null` when the failure happens at commit (a deferred constraint); the whole batch is then rolled back.
- Isolation is the database default. The contract promises atomicity and statement order, nothing more; conformance assumes nothing more. Non-transactional effects (sequence values) are not rolled back, as documented for `tx()`.
- `signal` and `timeout` apply to the whole batch. Where the driver can cancel, the batch rolls back (a timeout is kind `timeout`, an abort kind `cancelled`). Where it cannot (an HTTP request already sent), an abort or a lost response yields `outcome_unknown` (OKM1401), never a claim of rollback.
- Inside `tx()` a batch runs on a savepoint of the transaction connection: a failure rolls back to it and throws; the transaction survives if the caller handles the error. `DriverConnection.batch` on a connection with an open transaction always uses a savepoint and never commits the outer transaction (conformance test).
- A batch requires the primary; `.replica()` on it fails with OKM1840.
- The `batch.atomic` conformance suite runs on every adapter: all-or-nothing on success and on a failure at each position, failure index, deferred constraints, cancellation, timeout, batch inside `tx()`, connection loss mid-batch (`outcome_unknown`), and sequences not rolled back.

### 15.1 Topology, routing and consistency

A Target has a topology: exactly one primary endpoint and any number of replica endpoints. Replicas serve the same catalog and dialect, never separate catalogs; their driver capabilities may differ. Migrations run against primaries only. The primary is its own class of endpoint with its own pool and semantics; it is never "replica zero" of a read pool. With no replicas configured, every operation goes to the primary.

```ts no-check="topology illustration; url, r1, r2, and appSchema are defined in other sections"
export const db = await connect(
  topology({
    primary: url,
    replicas: [{ url: r1, weight: 2, name: "east" }, r2],
    routing: { probe: "1s", fallback: Fallback.primary },
  }),
  {
    schema: appSchema,
    onRoute(event) {
      // { op: "read", endpoint: "east", reason: "auto:east" }
    },
  },
);

await db.tasks.find({ limit: 50 }); // an eligible replica
await db.tasks.find({ limit: 50, route: "primary" });
await db.tasks.find({ limit: 50, route: "replica" });
const replica = db.route("replica"); // no close(), no route()
await replica.tasks.find({ limit: 50 });
```

An automatic read chooses one eligible replica. The pipeline is health (a closed circuit), then consistency and lag, then capacity, then `routing.select`. The default is `weighted`: smooth weighted round-robin, with state on the topology handle. Equal weights rotate in config order. A replica `weight` of `0` or below is OKM1120, so `weighted` only sees positive weights. `roundRobin` ignores weights. `leastConnections` uses the router's in-flight count. `latencyAware` uses an exponentially weighted moving average of round-trip time, alpha 0.2. A function `select(candidates, ctx)` runs for an automatic read with two or more candidates. A committed write moves the client-wide watermark, described below. `routing.consistency` is `Consistency.session` (the default) or `Consistency.eventual`. `routing.maxLag` is a duration or a size. `routing.fallback` is `Fallback.primary` (the default) or `Fallback.error`. On a topology client, `inspect().routing.reason` is the same string `onRoute` receives. A string or a pool stays `single-endpoint`. A migrate target that carries `primary`, `replicas`, `weight`, or `pool` is OKM1845 and is not resolved.

A string or a pool is one endpoint. It serves `route: "primary"` and `route: "replica"` from that endpoint. It has no `route`. A write's options do not take `route`. `route("replica")` injects the route, and the router raises OKM1840 for a write, a batch, a transaction, or a locking read. Inside `tx()`, `route: "replica"` is OKM1840 because the transaction already holds the primary connection. The dialect check (`select current_setting(...)`) always uses the primary. A statement whose text starts with `with` is treated as a write. A model that carries a table named `route` is OKM1120 at connect.

| `routing` key | Default | Meaning |
|---|---|---|
| `select` | `Select.weighted` | strategy over eligible replicas: `Select.weighted`, `Select.roundRobin`, `Select.leastConnections`, `Select.latencyAware`, or a function |
| `consistency` | `Consistency.session` | `Consistency.session`: reads are never older than the session's committed writes; `Consistency.eventual`: no watermark, only `maxLag` applies |
| `fallback` | `Fallback.primary` | automatic reads with no eligible replica go to the primary, or fail (`Fallback.error`, OKM1844) to protect the primary from read load |
| `maxLag` | none | eligibility filter: a duration (`"5s"`, `"500ms"`, `"2m"`) or a size (`"16MB"`, `"512KB"`, `"1GB"`, `"4096B"`). A bare number is OKM1120 |
| `probe` | `"1s"` | interval of the background health and position probes |

A replica entry is a URL or `{ url, weight?, name?, pool? }`. `weight` must be a positive finite number. `0` is OKM1120.

**Routing rules.**

1. **Requires the primary:** writes, `batch`, locking reads, advisory locks and anything inside `tx()`. Every other read is eligible. A replica constraint on one of these is OKM1840.
2. **Automatic.** An eligible read runs the pipeline and `routing.select`. A replica serves it when its replay position is at or beyond the client watermark and within `maxLag`. When the watermark is unknown, the read uses the primary (`fallback:position-unknown`), or OKM1844 when `fallback` is `Fallback.error`. When healthy replicas exist and none satisfies the watermark or `maxLag`, the reason is `fallback:behind`. When no replica is eligible the read follows `fallback`: the primary, or OKM1844 when `fallback` is `Fallback.error`. When every replica that passed consistency is saturated, the reason is `fallback:saturated`.
3. **`route: "primary"`** requires the primary.
4. **`route: "replica"`** and **`db.route("replica")`** require a replica. If none is eligible the call fails with OKM1843 and does not read the primary. This includes a topology with no replicas. The fix says to configure one or drop the route.
5. **One operation, one endpoint.** All statements of an operation (a `find` with includes, a multi-statement snapshot read) run on the endpoint chosen for it. Selection runs once for that operation. A connection failure before any result retries the read once, with the same strategy, over the replicas that remain. A replica constraint does not continue to the primary.
6. **Internal read-only transactions** that OKModel opens for an operation (snapshot reads, the `rls` context) are part of that operation and follow its routing. Only user `tx()` and writes require the primary.
7. **Pages of a cursor are separate operations.** Each is consistent with the client watermark. They are not one snapshot.

| Call | Endpoint | If no replica is eligible |
|---|---|---|
| write, `batch`, locking read, advisory lock, anything in `tx()` | primary | none needed |
| read, no constraint, replicas configured | replica (automatic) | primary, or OKM1844 with `fallback: Fallback.error` |
| read `route: "primary"` or `db.route("primary")` | primary | none needed |
| read `route: "replica"` or `db.route("replica")` | replica | OKM1843 |
| no replicas configured | primary | `route: "replica"` fails with OKM1843 |

**Candidate filtering, then selection.** Eligibility and choice stay different steps:

```text
all replicas → health → consistency and lag → capacity → selection strategy → one replica
```

- **Health:** a probe (`SELECT 1` plus the replay position) on each replica every `probe`. When `maxLag` is a duration, that probe also reads the replay timestamp. The primary is probed on the same interval when a watermark or `maxLag` needs its insert position. Consecutive failures open a circuit, and the replica is re-probed with backoff. A closed circuit passes. A primary probe failure does not open a circuit.
- **Consistency and lag:** a replica passes when its replay position is at or beyond the watermark and within `maxLag`. A cached position that already satisfies needs no round trip. Otherwise one on-demand replay-position check runs, then the next candidate. Lag is a constraint, not a strategy. The stage awaits that check. The shared scratch list is copied off before the await.
- **Capacity:** a replica whose pool is saturated is skipped for automatic reads. Saturated means the endpoint has a `max` and `stats()` reports `idle === 0`, `waiting > 0`, and `size >= max`. No `max` means not saturated. `route: "replica"` and `db.route("replica")` do not apply this check; the call waits for a connection like any other.
- **Strategy:** `weighted` (the default) is smooth weighted round-robin, the nginx algorithm, with state on the topology handle. Equal weights rotate in config order. `roundRobin` ignores weights and rotates over the eligible replicas. `leastConnections` picks the fewest in-flight statements, counted by the router around each execute, not from driver stats; ties stay in config order. `latencyAware` picks the lowest exponentially weighted moving average (alpha 0.2) of round-trip time. Successful reads and the health probe both feed it. The first sample is stored as itself. A replica with no sample loses to one that has one. Ties stay in config order. There is no random jitter. A function `select(candidates, ctx)` receives `{ name, weight, inflight, latencyMs, lag }` for each candidate (`lag` is the byte lag, or `null` when either position is unknown; `latencyMs` is `null` with no sample) and `{ op: "read" }`. It returns one of those objects or its `name`. Any other return is OKM1120 and the message names the return value. A throw is not caught here. The function runs only for an automatic read with at least two candidates. One candidate skips the call. `route: "replica"` and `db.route("replica")` do not call the function; with a function configured they take the first eligible replica in config order. A named strategy still runs for that route, and capacity does not.

**Consistency by commit position.** One watermark lives on the topology handle. The root, `for()`, `unscoped()`, `using()`, and `reserve()` share it. The router is one pool and cannot see which `db.for()` client issued a statement. A watermark per `for()` client would need bytes in `client.ts`, so that split is deferred. The client-wide watermark is the conservative behaviour in 0.5: a write on any of those clients moves the watermark for all of them. Carrying a position across processes (a cookie or a header) stays deferred (section 25).

- After a write commits, the watermark becomes `pg_current_wal_insert_lsn()` read after the commit. PostgreSQL does not return a commit LSN to clients, so this is an upper bound of the commit record, safe and occasionally stricter than needed. Reading it inside the transaction would be wrong: it gives the start of the commit record, which a replica can reach before it has applied the commit. `pg_current_wal_lsn()` is also wrong under `synchronous_commit=off`. Autocommit `execute` and `batch` read the insert LSN on the primary pool as soon as the statement returns. Any primary connection is a safe upper bound, because the insert LSN only moves forward and the commit is already done. `tx()` reads it on the reserved connection immediately after a successful `COMMIT`. A `ROLLBACK` or a failed commit changes nothing. The read is not sent inside the transaction, and it is not combined with `COMMIT` as one message. The cost is one extra round trip, and that read finishes before the write's promise resolves. A read issued after that promise sees the watermark. A read concurrent with an in-flight write has no guarantee. The extra round trip runs only when replicas are configured and `consistency` is `"session"`. `"eventual"`, and a connect with no replicas, do not read it. The watermark never moves backwards. Positions compare as integers parsed from the `X/Y` hex form. M0 confirmed the mechanism (the after-commit value was 40 bytes past the start of a 34-byte commit record; 0 read-your-writes violations). The extra fallback rate under write load is measured in P66 (D209).
- A replica may serve a read when its replay position is at or beyond the watermark. Replay positions only move forward, so the last observed value (from a probe or an earlier check) is a safe lower bound. If it already satisfies the watermark and `maxLag`, no round trip is needed. Otherwise one on-demand `pg_last_wal_replay_lsn()` check runs, then the next candidate, then the fallback.
- If the position read fails after a successful commit, the handle is marked `position unknown`. Automatic reads use the primary (`fallback:position-unknown`, or OKM1844 when `fallback` is `Fallback.error`) until the next successful position read: a later write's read, or a successful probe of the primary's insert position. `route: "replica"` and `db.route("replica")` with position unknown and `consistency: Consistency.session` are OKM1843. A stale replica is never used silently.
- `routing.consistency` is `Consistency.session` (the default) or `Consistency.eventual`. `Consistency.eventual` keeps no watermark. Only `maxLag` applies. Anything else is OKM1120.
- `routing.maxLag` is a string. Time forms are `"5s"`, `"500ms"`, and `"2m"`. Size forms are `"16MB"`, `"512KB"`, `"1GB"`, and `"4096B"` (`KB` is 1024). A bare number is OKM1120, because the unit would be ambiguous. Byte lag is the primary's current WAL insert position, sampled by the probe on the primary and refreshed on each tracked write, minus the replica's replay position. Time lag comes from the replica's replay timestamp, and only while that replay position is behind the primary's. A caught-up replica has lag zero, so an idle primary does not make replicas look stale. `maxLag` applies to automatic reads and to `route: "replica"` and `db.route("replica")`. A replica past the ceiling is not eligible. The strict routes fail with OKM1843 and do not use the primary.
- **Capability gate.** Positions need `replication.position` on the endpoint, detected per endpoint at connect. A primary without it, or a replica without it, means the watermark and the lag cannot be checked. After a write, automatic reads use the primary, and `route: "replica"` and `db.route("replica")` are OKM1843. `maxLag` excludes a replica that lacks position support. A read with no write yet and no `maxLag` still uses replicas. `consistency: Consistency.eventual` needs no positions except when `maxLag` is set.

**`onRoute`.** A topology connect option. The callback receives `{ op, endpoint, reason }` after an endpoint is chosen. `op` is `"read"`, `"write"`, `"tx"`, or `"lock"`. `reason` is `primary-required`, `constraint:primary`, `constraint:replica`, `auto:<name>`, `stream:<name>`, or `fallback:<no-replicas | unhealthy | position-unknown | saturated | behind>`. `stream:<name>` is every batch of a `.stream()` after the first, which stays on the endpoint the first batch chose. `behind` means healthy replicas exist and none satisfies the watermark or `maxLag`. A throw is swallowed and the operation continues. `inspect().routing` on that client reports the same reason strings. The preview does not call `onRoute` and does not move the selector. A string or a pool stays synchronous `single-endpoint` (D268).

### 15.2 Pools, connection affinity and target resolution

- **One pool per endpoint.** The primary has its own pool, sized independently of the replicas (`connect({ max })` sets the default; a replica entry's `pool` overrides it). Endpoint selection (the router picks an endpoint) and connection selection (the pool picks a connection) are separate steps; the router sees pool statistics only as a signal.
- **Nothing above the pool sees a connection.** A query resolves to an endpoint and never to a URL, a pool or a connection.
- **Exhaustion:** acquiring a connection waits up to `timeouts.acquire`, then fails with OKM1846 (kind `timeout`, category `transient`). It never spills into another endpoint's pool.
- **Transaction affinity.** `tx()` reserves one connection from the primary pool with `reserve()`; every statement of the transaction, its savepoints and the batches inside it run on that connection; it is released on commit, rollback or cancellation, and a callback that never settles is bounded by `timeouts.transaction`. A transaction is not subject to replica selection.
- **Target resolution (M5).** A Target's connection configuration comes from its resolver: the registry for tenants, `defineConfig` for the migration Target. Pools are keyed by the resolved configuration and capped (`tenancy: { registry, maxOpenTargets, idleTimeout }`); idle pools are evicted least-recently-used, pools with a reserved connection never. If opening a connection fails authentication (SQLSTATE 28P01 or 28000), the Target is re-resolved once and its pool replaced, so credential rotation needs no restart; the old pool drains. An unknown tenant or a failing resolver fails with OKM1845.

## 16. Typed raw SQL

`raw` and `explain` are functions on `okmodel/pg` (D268). An app that does not import them does not keep them. They are not methods on the query.

```ts no-check="illustration; the client comes from connect"
import { explain, fragment, ident, raw } from "okmodel/pg";

class NoteRow {
  id = "";
  title = "";
  n = 0;
}

const rows = await raw(
  scoped.notes,
  NoteRow,
  "read",
  fragment`select ${ident("id")}, ${ident("title")}, ${3} from notes`,
);
const described = await explain(db.notes, db.notes.find({ limit: 1 }));
```

- The class constructs with no arguments. Its own enumerable keys, in initializer order, are the result columns. A key that is a field of the table uses that field's decode. Any other key uses the initializer: a number, a boolean, or driver text. `null` stays `null`. A class with no initializers, a constructor that needs arguments, or a statement that is not one `select` or one write is OKM1602.
- `"read"` starts with `select`. `"write"` starts with `insert`, `update`, or `delete` and runs on the primary. A leading `with` is not a read.
- Identifiers are `ident(name)`, the TypeScript field. A hidden field is OKM1120, including `hidden({ filterable: true })`. A string, number, boolean, or null is a parameter. A comment, a semicolon, a `$`, or a backslash in the literal is OKM1125, the same rule as `fragment` (D266, D287).
- A scoped tenant read is wrapped so the tenant predicate sits outside the fragment. When the table is archivable, `archived_at is null` is in that same outer predicate. The select list must name the one primary key, besides the tenant key, with `ident`. Do not alias it. Anything else is OKM1702. A raw write on a scoped tenant table is OKM1702 and sends nothing. `unscoped("reason")` skips the tenant predicate. The archive filter still wraps a read. A missing tenant scope is OKM1701 from the existing table guard, before `raw` runs.
- A table that is not a tenant table runs the statement as written. A write still goes to the primary. An archivable table that is not a tenant table still wraps a read. That write is not failed closed.
- `explain(table, query)` sends `EXPLAIN` (not `ANALYZE`) outside production and returns `{ text, params, plan }`. In production (`NODE_ENV` is `"production"`) it does not send the statement. `plan` is null and `params` is empty.
- Recording column types with `okm build` into `okm.lock`, and `scoped.sql`…`.as(name)`, stays deferred. OKM1601 remains the code for a stale signature when that path exists. Untyped `sql.raw(text, "reason")` is not in this version (B-07). Result typing is the class initializers only: a joined or expression column that is not a field of the handle's table is not projected through another table's codecs (B-08).

## 17. Generics

```ts no-check="db.table and these generic aliases are not public exports"
class Crud<N extends TableName> {
  constructor(protected db: Client, protected name: N) {}
  list(opts: FindOpts<N>)            { return this.db.table(this.name).find(opts); }
  get(id: Id<N>)                     { return this.db.table(this.name).one({ where: { id } }).required(); }
  create(data: Insert<N>)            { return this.db.table(this.name).insert(data); }
  update(id: Id<N>, data: Update<N>) { return this.db.table(this.name).update({ where: { id }, set: data }); }
}

class ArchiveCrud<N extends TablesWith<"archivable">> extends Crud<N> {
  archive(id: Id<N>) { return this.db.table(this.name).archive({ where: { id } }); }
  restore(archiveId: string) { return this.db.table(this.name).restore({ archiveId }); }
}

function byOwner<N extends TablesWithColumn<"ownerId">>(db: Client, name: N, ownerId: string) { … }
```

`db.table(name)` returns a named `TableClient<N>`; `Tx` is `Client`; a CI suite of common generic patterns must compile without casts.

## 18. Extension

| Mechanism | Covers |
|---|---|
| Traits | table level: fields, presets, methods, write behavior |
| Observers in `connect({ observe })` | runtime observation, events only, cannot change queries: query, result, error, transaction phase |
| `t.custom()` | column types with codecs |
| Extensions in `schema({ extensions })` | database extensions (built-in, npm, project): types, operators, functions, index methods, lifecycle (section 4.1) |
| Tagged helpers | custom operators and SQL functions: `operator("near", (col, v) => sql`...`)` |

Which one to use:

| Need | Use |
|---|---|
| add columns and behavior to many tables | trait |
| a named, reusable query refinement on one table | preset |
| automatic isolation between tenants | tenancy |
| observe queries, results, errors, transactions | hook (cannot change behavior) |
| use a database extension (pgvector, pg_trgm) | extension |

```ts no-check="hook() and connect({ observe }) stay internal until 1.0"
export const tracing = (onSpan: (s: Span) => void) => hook({
  onQuery: (q) => { … },            // q.fingerprint, q.tables, q.sql — read-only
  onResult: (r) => { … },
  onError: (e) => { … },
  onNotice: (n) => { … },           // server-generated messages; events only
  onTransaction: (t) => { … },      // t.phase: "start" | "commit" | "rolled_back"; events only, no `next`
});

connect(url, { schema: appSchema, observe: [tracing(onSpan)] });
```

- Hookm are read-only in 0.x.
- Internally, traits, custom types, operators, hookm, dialects and drivers register through one contribution protocol with declared requirements. It stays internal until 1.0 so it can change; every built-in feature uses it.
- Dialects and drivers are validated by the conformance suite. A dialect is not accepted from outside before the core is split into an engine-neutral part and a PostgreSQL part (`decision:the-engine-order-is-postgresql-mysql-mariadb-sqlite`).

## 19. Migrations

### 19.1 Planning

- Diff from DDL snapshots to SQL. `okm migrate verify` replays the history into a scratch schema and plans each result back to that migration's stored catalog (section 19.3). Two files generated from the same parent fail there. There is no separate commutativity algorithm.
- **Renames are declared** (`.renamedFrom()`, `renamedFrom` table option). The planner never prompts; an ambiguous drop-and-add fails with OKM1530 and shows the line to add; stale declarations are reported by `okm check`.
- **Expand/contract classification:** every step is `expand` (additive, old code keeps working), `contract` (removes or changes), or `unclassified` (raw SQL only). The plan header is the strictest class, and each step prints its class and lock. Classification is advisory, backed by the linter and the previous-catalog check; it is not a proof of application behavior. A protected target treats `unclassified` as contract.
- **The plan shows locks:** each step lists the lock it takes and, with a reachable selected target, an estimate from `pg_class.reltuples` ("ACCESS EXCLUSIVE on tasks, about 4.2M rows; safe rewrite applied"). A backfill step with a row estimate also prints the batch count ("about 25K rows, about 25 batches"). The estimate is never a `count(*)`. `reltuples` of `-1` prints that the table was not analyzed. A table missing on the target prints `new table`. No selected target, or a target that cannot be reached, prints the lock alone and does not error. Estimates are not lint input and are not stored in the migration file (D194).
- **Safe rewrites (D193).** On a table that already exists in the before-catalog, the planner emits the safe form. A new table keeps the plain statements. An index is `CREATE INDEX CONCURRENTLY` or `CREATE UNIQUE INDEX CONCURRENTLY`, and a drop is `DROP INDEX CONCURRENTLY`, outside a transaction (lock `SHARE UPDATE EXCLUSIVE`). A check or foreign key is `ADD CONSTRAINT … NOT VALID`, then `VALIDATE CONSTRAINT` in its own committed step (`transactional: false`, lock `SHARE UPDATE EXCLUSIVE`), so the lock the add took ends before the scan starts, and a failed validate leaves the `NOT VALID` constraint for a resume that runs only the validate. Adding a check takes `ACCESS EXCLUSIVE`. Adding a foreign key, even `NOT VALID`, takes `SHARE ROW EXCLUSIVE` on both tables. Validating a foreign key also takes `ROW SHARE` on the referenced table. `SET NOT NULL` adds `CHECK (col IS NOT NULL) NOT VALID` under a generated name, validates it, sets not null (Postgres skips the scan because the floor is 15), then drops the check. A volatile default (`gen_random_uuid()`, `uuidv7()`, or a function the catalog marks volatile) adds the column nullable without the default, sets the default, fills existing rows with a batched backfill (`where` the column is null, plus the key range; D195), then the `SET NOT NULL` sequence when the column is required. A stable or constant default stays a plain `ADD COLUMN`. A unique constraint or primary key builds the unique index concurrently, then `ADD CONSTRAINT … UNIQUE USING INDEX` or `PRIMARY KEY USING INDEX`. Steps that take a brief `ACCESS EXCLUSIVE` (the `NOT VALID` add, `SET NOT NULL`, `ADD CONSTRAINT … USING INDEX`) run under `lock_timeout` and retry. A failed concurrent index is dropped before the error returns, so the target does not keep an INVALID index. Resume still drops an invalid index it finds after `pg_index.indisvalid` and rebuilds, and does not repeat a finished step. When that drop fails, the error names the index and `DROP INDEX CONCURRENTLY`. A type change that rewrites the table is not rewritten.
- **Linter** (OKM1510–1549). It reads the plan and the catalogs. It does not connect, and it does not see how many rows are stored. An existing table is one present in the catalog before the plan. Destructive, backward-incompatible, and data-dependent findings are errors. OKM1534, OKM1535, OKM1536, and OKM1537 are errors, and they fire only when the statement is not the safe form above. OKM1538 (a type change that rewrites the table) stays a warning, and only when Postgres rewrites the heap (D276): `varchar(n)` widening, `varchar` to `text`, `text` or `varchar` to unconstrained `varchar` or `bpchar`, a numeric precision increase at the same scale, `numeric(p,s)` to `numeric`, `integer` to `oid`, `cidr` to `inet`, `xml` to `text`, an unconstrained domain over the old type, and any domain to its base do not. A `USING` expression that is not a plain cast of the column still does. `timestamp` to `timestamptz` still does, because that rewrite is skipped only when `TimeZone` is UTC and the linter does not connect. There is no safe form in this version. The expand/contract recipe is [a type change that rewrites the table](type-change.md) (D285), and OKM1524 already requires a reason. `okm migrate verify` warns OKM1552 when a domain check or a `LANGUAGE sql` function body reprints differently from the migration catalog. That warning does not fail the command. A reprinted domain check is sealed before the OKM1547 plan (B-37). A `VALIDATE` that follows a `widen-check` does not fire OKM1531. Neither does a `VALIDATE` whose `NOT VALID` check was added earlier in the same migration on a column added in that migration with a constant default (or nullable without a default) (D301). Data-dependent errors fire on the step that validates or builds. Type preferences (`timestamptz`, `text`, identity generated always, `jsonb`) are warnings on `okm check` only. `okm generate` writes the file and prints findings, then exits non-zero on an error (stderr says apply will refuse until it is fixed). `okm migrate plan` and `okm check` print findings and exit non-zero on an error. `okm migrate apply` re-lints the files it is about to run and refuses an unresolved error with OKM1510 before any statement. A warning prints and the command still succeeds. OKM1706 and OKM1823 are thrown when the schema or `fn()` is built. They are not linter rules. Data statements in migration files other than `backfill()` steps are flagged (OKM1542), and so are `DO` and `CALL`, whose body is not analysed (D211). Required rows belong in `reference`, which is not a migration step (section 19.6, D198).

An override is a comment on the line directly above the statement, in the same plan-file form as `-- lock:` and `-- transactional:`:

```text
-- okm-allow OKM1511: the table is empty and nothing reads it
drop table "public"."notes";
```

The reason is the text after the colon. An override with a missing or empty reason, or with a code no statement in the step triggered, is OKM1510. An override silences only the code it names, on every statement of that step (D211).

| Code | Category | Severity | What it flags |
|---|---|---|---|
| OKM1510 | refusal | error | Unresolved lint error, or an override with an empty reason or a code no statement in the step triggered |
| OKM1511 | destructive | error | Drop table |
| OKM1512 | destructive | error | Drop column |
| OKM1513 | destructive | error | Drop enum |
| OKM1514 | destructive | error | Drop domain |
| OKM1515 | destructive | error | Drop function |
| OKM1516 | destructive | error | Drop view |
| OKM1517 | destructive | error | Drop extension (a dependent still in the catalog is OKM1814 before this finding) |
| OKM1518 | destructive | error | Drop materialized view |
| OKM1519 | backward-incompatible | error | Rename column |
| OKM1523 | backward-incompatible | error | Rename table |
| OKM1524 | backward-incompatible | error | Column type change |
| OKM1525 | backward-incompatible | error | New NOT NULL column with no default on an existing table |
| OKM1526 | backward-incompatible | error | Remove a default |
| OKM1527 | backward-incompatible | error | Shrink a character length |
| OKM1528 | data-dependent | error | New unique or primary-key constraint on an existing table |
| OKM1529 | data-dependent | error | New unique index on an existing table |
| OKM1531 | data-dependent | error | New check that validates existing rows |
| OKM1532 | data-dependent | error | New foreign key that validates existing rows |
| OKM1533 | data-dependent | error | Narrowing type change |
| OKM1534 | locking | error | Non-concurrent index create on an existing table |
| OKM1535 | locking | error | Add check without `NOT VALID` |
| OKM1536 | locking | error | Add foreign key without `NOT VALID` |
| OKM1537 | locking | error | `SET NOT NULL` that is not preceded by a validated `CHECK (col IS NOT NULL)` |
| OKM1538 | locking | warning | Type change that rewrites the heap (D276). No safe form in this version. The recipe is [a type change that rewrites the table](type-change.md) (D285) |
| OKM1539 | type-preference | warning | `timestamp` without time zone |
| OKM1540 | type-preference | warning | `varchar(n)` where `text` would do |
| OKM1543 | type-preference | warning | `serial` or a `nextval` default |
| OKM1544 | type-preference | warning | `json` where `jsonb` is available |
| OKM1545 | type-preference | warning | Identity that is not generated always |
| OKM1552 | reprint | warning | Domain check or `LANGUAGE sql` function body whose stored text differs (D276). Reported by `okm migrate verify`, not by an offline guess |

A backfill step stays one `UPDATE` in the file. The header is `-- backfill table=<table> key=<col[,col]> batch=<n>`, in the same comment style as `-- lock:`. `$1` is the exclusive lower bound and `$2` is the inclusive upper bound; null opens that side. The statement is idempotent (`where` the old value, or `where` the column is null). A table with no primary key is OKM1546 at plan time (D195).

Codes already used in this range, and not new linter rules, are OKM1520 (drift), OKM1521 (snapshot, reserved for P53A), OKM1522 (apply lock), OKM1530 (ambiguous rename), OKM1541 (picklist removal), OKM1542 (data statement), OKM1546 (backfill without a primary key), OKM1547 (replayed history differs, including a fork), OKM1548 (previous catalog not satisfied by an expand migration), and OKM1549 (stale head).

### 19.2 Applying

- Runs as a deploy-pipeline step, never at application boot; refuses known pooler URLs unless told otherwise.
- **One apply per database at a time.** `apply` takes a session-level advisory lock for the database, not for the target name, for its whole run. Push, baseline, resolve, seed, roles apply, and partitions maintain take the same lock. A second writer fails at once with OKM1522 instead of racing (the direct connection it requires is what makes a session lock reliable). The message names the command that holds the lock when that session's name is known.
- Sets `lock_timeout` and `statement_timeout`; retries lock timeouts with backoff.
- **Failure inside one migration.** A migration runs atomically in one transaction wherever PostgreSQL allows it. Steps that cannot run inside a transaction (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE` before use, `VACUUM`, and a backfill step) are split out by the planner as separate steps and marked so in the plan. Every step records a checkpoint in the target's history. On failure the run stops at the failing step, reports it and leaves the target at its last checkpoint; running `apply` again resumes from that step and repeats nothing that finished. A failed concurrent index is dropped before the error returns. A later apply still drops an invalid index that remains and rebuilds it. When the drop fails, the error names the index and the `DROP INDEX CONCURRENTLY` statement.
- **Forward-only.** There are no down migrations: they are rarely correct on real data, above all after a `contract`. Recovery is a new forward migration, or rolling the application back, which is safe because `expand` migrations keep the previous release working. `contract` is applied only after the new release is confirmed, and on protected targets it needs `--allow-protected`.
- `backfill()` is a step in the migration file, not a function exported from `okmodel` (D59, D195). It runs outside the migration transaction, one transaction per batch, under `statement_timeout` and `lock_timeout`. A lock timeout retries that batch. The built-in defaults are 1,000 rows, no pause, and a 30 second statement timeout, from `defineConfig({ backfill: { batchSize, pause, statementTimeout } })`. `batch=` on the step overrides `batchSize`. Each committed batch writes `okm_backfill` on the target (migration id, step index, last key as text, rows touched, batches, state, updated at). Apply creates that table if it does not exist, so an existing database gains it with no migration file. A rerun resumes from the stored key and does not repeat a finished batch. A step already in `okm_history` is skipped. The finished step is a normal history row; `okm_history` does not change. A protected target refuses the step unless `--allow-protected`, and that check runs on every batch. A column-tenancy table is one pass over the whole table. Iterating tenants belongs to schema-per-tenant and database-per-tenant (M5).

### 19.3 Drift

**Comparison pipeline:** introspect, then the dialect's `normalize`, then compare. Expressions that the database rewrites (defaults, checks, generated columns, view and function bodies) are not compared as text: the declared definition is applied to a scratch database and read back, and both sides go through the database before comparing.

The catalog hash is computed over the normalised structure (D117). `connect()` compares that hash with `okm_meta` in the dialect query. Equal hashes return without reading `okm_history` or `.okm/catalog.json`. A difference, when `catalog.hash` is present, loads `.okm/catalog.json` once per process and does not rebuild the catalog from the schema. A missing file, or a file whose hash does not match, is OKM1027. The class is the value stored in `okm_history`; startup does not plan the SQL again (D197). This check is not part of `okm migrate verify`.

The startup hash leaves out roles, grants, and default privileges (D208). They come from `defineConfig({ roles })`, which `connect()` does not read. It also reads what the schema wrote where the config changed it: role keys in policies and function bodies, and no `okm_refresh_*` function (`decision:the-startup-hash-reads-what-the-schema-wrote`). `okm_meta`, `okm_history`, `.okm/catalog.json`, and `.okm/catalog.hash` store that same catalog, so `connect()` after an apply with roles needs no `catalogDir`. `okm check` and `okm doctor` still verify roles and grants. A catalog without them hashes as it did before. A database applied before D208 with roles stores the hash that counted them; `okm migrate apply` moves that hash to the startup hash when it is exactly the hash of a migration already in `okm_history`, including when nothing is pending, and prints `restamped <migration id>`. That rewrite is a history repair, so a protected target needs `--allow-protected`. Any other stored hash is left alone and stays OKM1520.

`okm migrate verify` is the CI command for a migration history (D196). It does not prompt and it does not depend on colour. Exit zero prints `ok N migrations`, then one line that the replay uses empty tables and does not catch a step that fails only on real data: NOT NULL on a populated column, a unique index over duplicates, a check over existing rows, a foreign key validation, or a cast. Any failure exits non-zero. One failure prints its code, message, and fix. Several failures print one greppable line per failure, each prefixed with its code.

The command creates a scratch schema on the selected target, named `okm_check_` plus a random suffix, inside one transaction. It replays every migration in order with `search_path` set to that schema and ends the transaction with `ROLLBACK`. The schema is dropped when the command returns, including after a failure. The replay does not leave a system catalog or a real ACL changed. An extension is database-wide. When that extension is already installed, the replay moves it into the scratch schema for the transaction instead of running `CREATE EXTENSION` again. `ROLLBACK` restores the schema it had. After each migration it introspects the scratch schema and plans back to that migration's stored catalog. A remaining step is OKM1547. Before that plan, a domain check or a `LANGUAGE sql` function body that reprints differently from the migration catalog is warning OKM1552 (D276). `-- okm-allow OKM1552: reason` on that step silences it. An empty reason, or an allow when the stored text matches, is OKM1510. The warning does not fail the command. A reprinted `LANGUAGE sql` body is not OKM1547 (D273). A reprinted domain check or table check (including a picklist) is sealed before that plan (B-37, D128), so it is not OKM1547. The message names the migration and prints the steps. Two migrations generated from the same parent are that failure: `migration X was generated from a different parent than Y`. There is no separate commutativity check. Transaction control in a step (`COMMIT`, `END`, `ABORT`, `ROLLBACK`, `BEGIN`, `START TRANSACTION`, `PREPARE TRANSACTION`, `COMMIT PREPARED`) is OKM1551 before any replay, including inside a `DO` body. A `COMMIT` or `ROLLBACK` inside `CREATE FUNCTION` or `CREATE PROCEDURE` is not OKM1551. A `BEGIN ATOMIC` body on those statements is one statement: semicolons inside it do not split it, and its closing `END` is not OKM1551. `BEGIN ATOMIC` outside those statements is still OKM1551. `-- okm-allow OKM1551: reason` does not let check run it. Apply does honor that allow. Run the command as a non-superuser: a superuser replay can execute `COPY ... PROGRAM` and `lo_import`. `VACUUM`, `CREATE DATABASE`, `DROP DATABASE`, and `ALTER SYSTEM` are skipped and named after `ok N migrations`. A concurrent index runs without `CONCURRENTLY`.

For migration N, catalog N−1 is the previous release. Every table, column, constraint, and type in N−1 must still exist in N with the same type, and nullability must not be tightened without a default. A gap is OKM1548 unless the migration's recomputed class is `contract`. The class is recomputed from the SQL steps' kinds. A step with no kind is classified by planning N−1 to N again. A hand-edited `-- class:` line is not trusted: changing it to `expand` fails this check even when the kinds are contract. The check is schema-level. It does not prove application behaviour.

`okm generate` must have nothing to write, decided by the same code on the verify target (server reprint and stored-only changes included). A difference is OKM1549, and the fix is to run `okm generate`.

The history is linted with the same linter as apply. An error fails. An override with a reason is respected. `defineConfig({ lintFrom: "<migration id>" })` is the adoption baseline: files before that id are not linted by this command, and the id itself is linted. Apply still lints only migrations that are pending on the target.

The scratch schema is a write, so a protected target is refused (OKM1850). The message says to point the command at a throwaway Postgres. `--allow-protected` does not lift it.

`--provision` also installs the head snapshot into a second scratch schema and compares it with the replay. Each side is one transaction that ends with `ROLLBACK`. A difference is OKM1521 and names the object. The default command does not provision (D198).

The startup compatibility check allows the database to be ahead of the app by `expand` migrations. Ahead by a `contract` migration, or behind the app, fails with OKM1520. The message names the migration. The fix says to apply that migration or change the deploy order. A database with no recorded catalog hash skips the check, so an existing database can adopt OKModel. `connect({ requireMeta: true })` makes that missing hash OKM1520. The option is explicit: the target name and `NODE_ENV` do not turn it on. A production connection sets `requireMeta`.

### 19.4 CLI

| Command | Does |
|---|---|
| `okm build` / `okm dev` | validate schema, emit `.okm/`, update typed-SQL signatures; `okm dev` starts a local PGlite database in `.okm/dev-db` when no dev target is configured (real Postgres, no Docker) |
| `okm catalog export [--json] [--out <file>]` | write the column snapshot a dependent verifies (table names plus each column's name, type, and nullability). Not the full catalog; that is `describe(schema)`. `--json` prints it. `--out` writes it. With neither, the JSON is printed |
| `okm check` | capabilities, unlisted tables, stale renames, lint |
| `okm migrate plan <name> [--json]` | plan, classify, lint. `--json` prints a document (`name`, `class`, each step's `class`, `lock`, and `sql`, and findings) instead of the SQL text. The lock string is the human `-- lock:` line, including row estimates (D279). Same engine as `plan(name, options)` from `okmodel/migrate` (D298) |
| `okm migrate apply` | apply with timeouts, retries, checkpoints and resume; on an empty target it provisions from the current snapshot (section 19.6). Flags: `--target <name>` (required when several targets exist), `--allow-protected`, and `--allow-contract-gap` for the fleet contract-order gate. `--class`, `--canary`, and `--concurrency` are unbuilt (section 19.5). `--max-failures` exists on `--fleet`. Same engine as `apply(options)` from `okmodel/migrate` (D298) |
| `okm migrate status` | per target: version, catalog hash, state (`current`, `behind by expand`, `behind by contract`, `ahead by expand`, `ahead by contract`, `failed at step N (resume with okm migrate apply)`), with a separate `protected` column. Read-only, including on a protected target. Same engine as `status(options)` from `okmodel/migrate` (D298) |
| `okm migrate verify` | CI: replay the history into a scratch schema (OKM1547), previous catalog (OKM1548), stale head (OKM1549), and lint. Exit zero prints `ok N migrations` and the empty-table limit. A protected target is refused. No prompts |
| `okm migrate baseline` | adopt an existing database that already matches the head snapshot (D299, section 19.6). Introspects, refuses a managed mismatch (OKM1858) with the plan that would reconcile it, reports unmanaged objects without altering them, and writes only `okm_meta` and `okm_history` as `baselined@<migration id>`. A target that already has OKModel history is OKM1857. Idempotent when that mark and hash are already present. History repair: a protected target needs `--allow-protected`. Flags: `--target`, `--allow-protected`, `--allow-pooler`, `--dry-run`, `--json`. The programmatic entry is `baseline(target)` from `okmodel/migrate` |
| `okm generate` | produce migration SQL from the schema, including extension lifecycle; no TS is generated |
| `okm push` | prototype sync; blocked on a `protected` target (section 19.7). A target named `production` is not blocked unless that entry sets `protected` |
| `okm pull` | read one database and write one table file per table, plus the schema file (D275, D278). Written: tables, columns (type, default, nullability, identity, stored generated), primary and composite keys, unique constraints, checks, single-column foreign keys, indexes (partial and expression when the index has a column), identity sequences, enums, domains, extensions, functions, triggers, views, and materialized views. A view is the SQL-string form. Views and `BEGIN ATOMIC` bodies take edges from `pg_depend`. A plpgsql or SQL-string body gets lexical `dependsOn` candidates. A scratch replay with `check_function_bodies` on marks each function `verified` or `candidate-only`. Policies, procedures, and event triggers are written, with `rls` for row level security. Printed under `not pulled yet`, with a count: roles, grants, default privileges, aggregates, rules, and anything `table()` cannot say (a composite foreign key, a standalone sequence, an expression index with no column, a column type with no builder, a foreign key to a column that was not pulled). A binding that matches an okmodel import (`t`, `table`, `columns`, `sql`, `index`, `schema`, `extension`, `fn`, `trigger`, `view`, `materializedView`) is written with `Name` appended, and `sqlName` keeps the database name. A foreign key to an unselected schema is listed and not written. The same table name in two selected schemas is OKM1023. An existing file is OKM1855. `--import-ext` is `ts` (the default), `js`, or `none` and changes only the relative import specifier. The selected namespaces are read-only, including on a protected target |
| `okm ext list\|check\|scaffold <name>\|test <file>` | list the extensions the connected server can install and the version that is installed; check those versions against the schema; print a starting `extension()` definition from the server catalog; check a definition file's types, operators, functions, and index methods against that server. All four are read-only, including on a protected target. `scaffold` writes a file only with `--out` and never overwrites |
| `okm seed <file>` | seeds with factories |
| `okm import drizzle <path>` | convert a Drizzle schema into table files with the same emitter as `okm pull` (D280). The file is imported with the project's own `drizzle-orm`, which runs that code. okmodel does not depend on it. A missing `drizzle-orm` is OKM1856. An existing file is OKM1855. Needs no database. Composite foreign keys, `relations()`, custom types, views, and sequences `table()` cannot map are printed under `not imported` |
| `okm doctor [code]` | explain a code or diagnose the project |
| `okm driver test <driver>` | run the conformance suites against one driver (`pglite`, `postgresjs`, `pg`, `bun`, `neon`, or a module path). `--url` is the Postgres URL. `pglite` does not use it. The other built-ins need `--url` or `DATABASE_URL` |
| `okm upgrade` | Unbuilt. There is no codemod command. |

### 19.5 Targets

The migration engine works on a list of Targets from the start (a list of one in M1): catalog → plan → `TargetRunner` → Target → resolver → connection (the target's primary, with the migration role).

- **A Target is a logical destination** (name, class, protection flag, namespace binding), never a connection (invariant H). Plans and run state contain Target names, not URLs, credentials or tenant connection details. The runner resolves each Target at execution time: `defineConfig({ database })` for the single target, the tenant registry for tenants. Credential rotation, tenant discovery and topology changes therefore need no change to a plan.
- **Two classes.** `shared` (one) and `tenant` (many, under schema-per-tenant or database-per-tenant). Expand applies shared, then tenants; contract applies tenants, then shared, because tenant tables may reference shared tables.
- **History per target**, so each tenant records its own version (section 19.6 for new targets).
- **One runner** (`TargetRunner`) serves `okm migrate apply` for one target: the units to run, the retries, the checkpoints, and a per-target report. `apply` calls it with a list of one. Bounded concurrency, several targets, canaries, class flags, and the control database are M5 and are not built. A backfill checkpoint lives in `okm_backfill` on the target. Every step calls the protection policy for its Target (section 19.7).
- **Runtime compatibility is per tenant:** a tenant behind by `expand` migrations works; behind by a `contract` migration fails closed for that tenant only (OKM1520). The check runs at a tenant's first connection (the catalog hash fast path) and is cached.
- Migrations never run against a replica.

**Rollout control (many targets, M5).** Unbuilt. `--class`, `--canary`, and `--concurrency` are not flags. The fleet that exists is `okm migrate apply --fleet` with `--target`, `--group`, `--parallel`, `--max-failures`, `--plan-file`, and `--report`. The table below is the unbuilt design:

| Flag | Meaning |
|---|---|
| `--target <name>` (repeatable) | only these targets; a tenant target is named `tenant:<id>`, the shared and named environment targets by their names |
| `--class shared\|tenant` | only one class |
| `--canary <n>` | apply to the first `n` tenants in registry order and stop; contract steps are skipped and reported as pending; a later plain `apply` continues with the rest from their checkpoints |
| `--concurrency <n>` | targets in parallel; the default is 2 for `schemaPerTenant` (tenants share one catalog and its locks) and 8 for `databasePerTenant` |
| `--max-failures <n>` | stop scheduling new targets after `n` failures (default 3), so a migration that breaks every tenant is halted early; unstarted targets stay pending |

- **Contract gating.** A `contract` step applies to a tenant only if that tenant already has every earlier migration. The shared `contract` step is evaluated against the whole registry, not the scope: it runs only when every registered tenant has the migration. Any partial scope (`--canary`, `--class`, a `--target` subset) skips contract steps and reports "contract pending (N tenants not at this migration)"; if any tenant failed or is pending, the shared step does not run (D123). No tenant is left referencing something already removed.
- **Second pass.** When the run finishes the runner reads the registry again and processes tenants created while it was running.
- **Failures are isolated and resumable.** A failed target is recorded with its step and error; the exit code is non-zero; a later `apply` processes only failed and pending targets.
- `okm migrate status` shows all targets in one table, with the same states the runtime check uses: `current`, `behind by expand`, `behind by contract`, `ahead by expand`, `ahead by contract`, and `failed at step N (resume with okm migrate apply)`.

### 19.6 Provisioning a new target

A new Target is created from the current provisionable snapshot, not by replaying history (invariant J).

- Every migration stores a catalog snapshot of the catalog after it. The file is catalog JSON, not a second copy of the SQL. The latest catalog is the head snapshot. Installing it plans that catalog from an empty catalog, so grants and roles are included and a new table keeps the plain statements.
- **`okm migrate apply` on an empty target** (no `okm_meta`, `okm_history`, or `okm_backfill`, and nothing else in its namespace) installs the head snapshot and the `reference` rows, records the head catalog hash and a `provisioned@<migration id>` entry in the target's history, and runs no expand, backfill or contract step. A target that is not empty and has no history is refused (OKM1851). A target that already has those tables is tracked: apply continues with pending files and does not install the snapshot again.
- The programmatic entry `provision({ target })` from `okmodel/migrate` provisions one configured target and uses the same policy. Registry `create(id)`, creating a schema per tenant, and creating a database per tenant are M5.
- **Programmatic migrate API (D298).** `plan(name, options?)`, `apply(options?)`, and `status(options?)` on `okmodel/migrate` share one implementation with the CLI. They do not exit the process, prompt, or read stdin. `options.config` is the same path as global `--config`. `plan` returns serialisable steps (`id`, `class`, `sql`, per-step `lint`) plus the CLI text and `--json` document. `apply` returns `{ target, applied, text }` and resumes from stable `${migrationId}:${stepIndex}` history ids. `status` returns, per target, `state` (`Compat.current`, `Compat.behind`, `Compat.ahead`, or `Compat.diverged`), `kind` (`expand` or `contract`) when the state is behind or ahead, `resume` when a migration stopped between steps, the pending step ids (`${migrationId}:${stepIndex}`), and the same TSV text the CLI prints. The CLI states are `current`, `behind by expand`, `behind by contract`, `ahead by expand`, `ahead by contract`, and `failed at step N (resume with okm migrate apply)`. A coarse `compatibility` of `up to date`, `pending`, `ahead by expand`, or `diverged` is not in 0.12. A missing config is `invalid` and names `okmodel.config.ts` and `--config`.
- **`okm migrate baseline` on an existing database** (D299) records the head snapshot as applied without running schema changes. It introspects the target and plans managed objects against the head catalog. A difference is OKM1858 and prints that plan; nothing is marked applied. Objects the model does not name are reported as unmanaged and are never dropped or altered. A target that already has OKModel history is OKM1857. A repeat with the same `baselined@<migration id>` and catalog hash prints `already baselined` and changes nothing. The write creates `okm_meta` and `okm_history` when absent and inserts only those rows. The operation is history repair (section 19.7), so a protected target needs `--allow-protected`. `baseline(target)` from `okmodel/migrate` is the programmatic entry. The adoption recipe is `okm pull`, `okm generate`, then `okm migrate baseline`.
- **`okm migrate verify` does not provision by default.** It still replays history into a scratch schema (OKM1547). `--provision` installs the head snapshot into a second scratch schema, replays the history into the first, introspects both, normalises type names (D191), and compares. A difference is OKM1521 and names the object. A protected target is refused, and `--allow-protected` does not apply.
- **Reference data.** Rows the application needs to exist are declared with the table option `reference` (section 6.2). The rows live on the schema, not in the catalog and not in the catalog hash (D198). Provisioning and every `migrate apply` insert a missing key and never update or delete. Changing a label does not update. Dropping a declared row does not delete. A new key is inserted on the next apply without a DDL migration. The statements are classified `expand`. Data steps that transform existing rows are `backfill()`; they are not replayed on an empty target because it has no rows. OKM1542 flags a data statement in a migration file outside backfill, and a `DO` or `CALL` whose body is not analysed (D211). Reference inserts are not migration steps, so they are not flagged.

### 19.7 Protected targets

`protected` means that only additive, reversible-by-design work runs without a deliberate decision. It does not mean no schema change is ever allowed. One function, `assertTargetPolicy(target, operation)`, in L4 is called by every entry point: the CLI, the migration engine, `backfill()`, `okm seed`, the `TargetRunner` and `provision`. No command bypasses it (`protected.policy` enumerates every operation class against protected and unprotected targets).

| Operation class | On a protected target |
|---|---|
| read-only: `plan`, `status`, `okm check`, `okm ext verify`, `okm ext scaffold`, `okm ext test`, drift, `verify`, `pull`, `catalog export`, `inspect` | allowed |
| `okm migrate verify` | refused. The command writes a scratch schema. Point it at a throwaway Postgres. `--allow-protected` does not apply |
| `expand` migration (including extension add and upgrade) | allowed |
| `reference` rows | allowed (additive) |
| `provision` | allowed only on an empty target |
| `contract` migration (including extension move and remove) | blocked |
| a migration step without a classification (raw SQL) | blocked (treated as `contract`) |
| `okm push` | blocked |
| `backfill()` | blocked |
| `okm seed` | blocked |
| history repair (baseline, mark as applied) | blocked |

- Blocked operations run with `--allow-protected`. It is a per-invocation flag (and the `allowProtected` option of the engine API); there is no environment variable that implies it, and in a multi-target run it applies only to the selected targets and is printed in the report.
- A blocked step fails that Target with OKM1850 and the runner continues with the others (failure isolation).
- Protection never affects the application's runtime `connect()`. It is a property of the physical database (D122): under `schemaPerTenant` all tenants share one database, so protection must be uniform and a mixed registry fails with OKM1852; per-tenant protection requires `databasePerTenant`.

### 19.8 Environments and previews

An environment is a named Target. Nothing about an environment is inferred from `NODE_ENV` or a URL.

An empty target installs the head snapshot (section 19.6). A target that already has history replays pending files. A rehearsal on a clone still replays those files.

- **Named targets.** `production`, `staging` and `preview` are entries of `targets` (section 3.1); protection is declared on the entry that needs it. A pipeline names its target explicitly (`okm migrate apply --target production`), so a preview job cannot act on production by omission (OKM1853).
- **Production is declared protected.** A target named `production` is not protected by its name. Set `protected: true` on that entry. `connect({ requireMeta: true })` is the matching runtime check for a missing `okm_meta`; it is also explicit and is not inferred from the name.
- **Aliasing guard.** `okm check` and `okm doctor` compare the resolved hosts and database names of all targets and fail when targets that resolve to the same host, port and database differ in protection (OKM1852); two unprotected targets may share a database.
- **Preview environments.** One ephemeral database or schema per pull request, created by infrastructure (Neon branching, `CREATE DATABASE`, a container; the OKModel CI recipe uses Docker Compose). Steps: create the empty database, `okm migrate apply --target preview` (installs the head snapshot and `reference` rows without replaying history, section 19.6), optionally `okm seed`, deploy the application with the preview URL. Deleting it when the pull request closes is the infrastructure's job: OKModel never drops a database.
- **Migration rehearsal.** To test pending migrations against realistic data, clone or branch the production database, register the clone as a target, and run `okm migrate apply --target rehearsal`. The report gives per-step duration, the locks taken, retries and failures, on the real history and data shape rather than on an empty snapshot. It is a recipe over existing commands, not a separate command.
- **Reproducibility.** A preview built from the head snapshot and a rehearsal built by applying history must reach the same catalog. `okm migrate verify --provision` is that comparison (OKM1521). Without the flag, `okm migrate verify` proves that each migration's SQL replays to its stored catalog.
- The official GitHub Action is the composite action `.github/actions/migrate` (`uses: omqkhafi/okmodel/.github/actions/migrate@<ref>`). It runs `okm migrate verify` and `okm migrate plan --json` against the required `target` input and posts one sticky pull-request comment: the strictest class, each step's class and lock, the row estimates on those lock lines, and the linter findings with their codes. A lint error or a failed check fails the job with that command's exit code. `preview: true` runs `okm migrate apply --target <that name>` and, when `seed` is set, `okm seed`, on a database URL the caller passes. The action does not create or drop a database and does not infer a target (OKM1853). The comment uses `GITHUB_TOKEN` with `pull-requests: write`. A fork pull request receives no secrets, so preview is for a pull request in the same repository (D279).

## 20. Testing

```ts no-check="needs a running database and the application's schema"
import { testing } from "okmodel/testing";
import { open } from "okmodel/pg/pglite";

const t = await testing(open(), { schema: appSchema });
const f = t.factories({
  users: (x) => ({ email: x.email(), name: x.name() }),
  tasks: (x) => ({ title: x.words(3), listId: x.ref("lists") }),
});

test("tenant A cannot read tenant B", async () => {
  const [a, b] = await f.tenants.createMany(2);
  await f.tasks.create({ tenantId: b.id });
  expect(await t.db.for({ tenantId: a.id }).tasks.count()).toBe(0);
});

test("today view runs one query", async () => {
  const tenant = await f.tenants.create();
  const user = await f.users.with({ tasks: 20 }).create({ tenantId: tenant.id });
  await t.expectQueries(1, () => loadToday(t.db.for({ tenantId: tenant.id }), user.id));
});
```

`testing(open(), { schema })` returns `{ db, factories, expectQueries, isolation, close }`. The driver is a real pool from `open()` (`okmodel/pg/pglite` or `okmodel/pg/postgresjs`). The database is never mocked. `isolation()` runs every tenant table's basic queries under tenant A against a row of tenant B and fails on a leak, naming the table, the query, and the row. It then reads every tenant view and materialized view: both tenants' rows are inserted into the underlying tables, a materialized view is refreshed, and a row of tenant B is a leak. The report is `{ checked, views, skipped }`. Global tables and global views are skipped and listed with the reason from `global("reason")`. `okm seed <file>` loads a module whose default export receives that harness. A protected target refuses the command unless `--allow-protected` (D199, D233). See [testing](testing.md).

**Testing principles.** Tests assert observable results, state changes, errors and emitted events of production code. The database is never mocked in ORM tests (PGlite or real Postgres); mock only external boundaries. File-content checks are for shipped artifacts, exports and cross-runtime contracts, never for source strings.

**Repository checks (CI).** `docs:check` (section references, error codes against the registry, milestone consistency), `publint` and `arethetypeswrong` for the exports of an ESM-only package across Node, bundlers and runtimes (D112), an API report that fails on accidental public-API changes, no runtime dependencies in the core, no `node:*` imports in the core, the layer import graph (`layers-check`), and a size budget.

**Capability matrix.** The registry and the conformance suite are tied together in CI: every capability a driver declares has at least one conformance test that the driver passes, and a test that needs an undeclared capability is skipped explicitly. A declared capability without a test fails the build. `emulated` features run the same tests (the result is checked, not the mechanism). The docs' compatibility table is generated from these results, not written by hand.

**Driver conformance suite** (`okmodel/conformance`): the same semantic tests against any adapter — null semantics, codecs (numeric, bigint, timestamps, JSON), defaults and generated values, `RETURNING`, transactions, the atomic `batch` contract (section 15), connection reservation and release, error mapping, constraints, pagination and cursors, locking, concurrency, and the small-API semantics table (section 12).

`okm driver test <driver> [--url <url>]` runs that suite against the driver the argument names. `<driver>` is `pglite`, `postgresjs`, `pg`, `bun`, `neon`, or a path to a module that exports `name`, `capabilities`, `open`, and `connect`. `--url` (or `DATABASE_URL`) is the Postgres URL. An in-process driver does not need it. The report is one dialect, `postgres`. Each row is a case id, the behavior, and `pass`, `fail`, or `unsupported`. An unsupported row names the capability the driver lacks (`cancel`, `describe`, `stream`, `listen`, `notices`, `one connection`, `no socket to cut`). A failure exits 1. An unsupported case does not. A driver that cannot run atomic `batch` fails the command.

**Topology tests.** Consistency is tested on real streaming replication (a primary and replicas in CI service containers, replay paused with `pg_wal_replay_pause()`). Router and selection logic may run over several independent PGlite instances as endpoints, with replication state supplied through the documented `ReplicaState` seam; no test mocks the database itself. First-party adapters must pass it in CI; community adapters run `okm driver test` (M2). The Neon topology (one primary and two read replicas) runs when its credentials are set and skips otherwise, so CI does not need those secrets. A replica can lag the primary. That read is polled, and a miss stays a miss.

**Migration verification:** apply the full history to an empty database; after each migration, introspect and compare with the catalog (zero diff); check the previous release's catalog against the new schema. Comparison uses the normalisation pipeline of section 19.3.

## 21. Guards

| Guard | Enforced by | Code |
|---|---|---|
| Unknown table, FK problems, duplicate names | types + startup | OKM1020–1023 |
| Table file not in schema | `okm check` | OKM1024 |
| Dependency cycle in the catalog | schema | OKM1026 |
| Catalog document this version cannot read (unknown version or malformed) | load | OKM1027 |
| Invalid column definition, `.unique()` on a gin or gist index, or a `schema()` casing other than snake or camel | schema | OKM1060 |
| A key an option object does not take, anywhere (`table()`, `schema()`, a trait, a column modifier, `tx()`, a config file, and so on), or a value an option does not take | call or schema build | OKM1120 (one sentence: the call, the key, the accepted set, a did-you-mean within edit distance 2) |
| A codec rejects a value (not numeric text, not a valid temporal value, wrong shape) | runtime | OKM1210 |
| Validation failed. `issues` lists each path and message key | runtime | OKM1200 |
| A validation form from 0.11, or a rule that is not a value from `v` | schema build | OKM1120 |
| Preset name collides with a client method or the reserved list | types, `trait()`, and `connect()` | OKM1040 |
| A preset name defined by a table and a trait, or by two traits | schema | OKM1040 |
| A preset does not return its builder | runtime | OKM1121 |
| Trait field conflict | schema | OKM1012 |
| `find` without `limit` | runtime | OKM1101 |
| Unfiltered `update`/`delete` | runtime | OKM1102 |
| `undefined` in an `update`/`delete`/`archive`/`restore` filter, or in an upsert key | runtime; the write `where` types also stop accepting it | OKM1129 |
| `archive`/`restore` on a non-archivable table (dynamic call) | runtime | OKM1052 |
| `upsert` target not unique | types | OKM1104 |
| To-many include without `limit` | types | OKM1105 |
| Feature needs a newer engine than `minPostgres` allows | schema build | OKM1812 (an explicit `uuidv7()`; OKM1110 is retired) |
| A dynamic call the driver's capabilities do not allow | runtime | OKM1111 |
| Unknown field name at runtime, or a hidden field in `where` or `orderBy` | runtime | OKM1120 |
| Object where a value is expected | runtime | OKM1121 |
| A composed fragment is empty, unbalanced, or not a number in `select` | runtime | OKM1125 |
| Cursor used with a different order | runtime | OKM1130 |
| Composition breaks a core invariant (final safety verification) | runtime | OKM1190 |
| Unsafe migration, or an override with an empty reason or a code no statement in the step triggered | lint / apply | OKM1510 |
| Drop table | lint | OKM1511 |
| Drop column | lint | OKM1512 |
| Drop enum | lint | OKM1513 |
| Drop domain | lint | OKM1514 |
| Drop function | lint | OKM1515 |
| Drop view | lint | OKM1516 |
| Drop extension | lint | OKM1517 |
| Drop materialized view | lint | OKM1518 |
| Rename column | lint | OKM1519 |
| Drift beyond expand compatibility | startup | OKM1520 |
| Snapshot provisioning differs from replayed history | `okm migrate verify --provision` | OKM1521 |
| Another command holds the apply lock for this database | CLI / engine | OKM1522 |
| Rename table | lint | OKM1523 |
| Column type change | lint | OKM1524 |
| New NOT NULL column with no default on an existing table | lint | OKM1525 |
| Remove a default | lint | OKM1526 |
| Shrink a character length | lint | OKM1527 |
| New unique or primary-key constraint on an existing table | lint | OKM1528 |
| New unique index on an existing table | lint | OKM1529 |
| Ambiguous rename | plan | OKM1530 |
| New check that validates existing rows | lint | OKM1531 |
| New foreign key that validates existing rows | lint | OKM1532 |
| Narrowing type change | lint | OKM1533 |
| Non-concurrent index create on an existing table | lint (error) | OKM1534 |
| Add check without `NOT VALID` | lint (error) | OKM1535 |
| Add foreign key without `NOT VALID` | lint (error) | OKM1536 |
| `SET NOT NULL` on an existing column, without the validated check | lint (error) | OKM1537 |
| Type change that rewrites the table | lint (warning) | OKM1538 |
| `timestamp` without time zone | lint (warning) | OKM1539 |
| `varchar(n)` where `text` would do | lint (warning) | OKM1540 |
| Picklist value removal with data | plan | OKM1541 |
| Data statement in a migration outside `backfill()`, or `DO` or `CALL` | lint | OKM1542 |
| `serial` or a `nextval` default | lint (warning) | OKM1543 |
| `json` where `jsonb` is available | lint (warning) | OKM1544 |
| Identity that is not generated always | lint (warning) | OKM1545 |
| Backfill of a table with no primary key | plan | OKM1546 |
| Replayed migration differs from its stored catalog, or was generated from a different parent | `okm migrate verify` | OKM1547 |
| Previous catalog is not satisfied by an expand migration | `okm migrate verify` | OKM1548 |
| Last migration catalog does not match the schema | `okm migrate verify` | OKM1549 |
| Disabling row-level security, dropping a policy, creating or altering one that is not the emitted predicate, granting `BYPASSRLS`, or changing the owner of a tenant table | lint | OKM1550 |
| `COMMIT`, `ROLLBACK`, or other transaction control inside a migration step, including a `DO` body. A function or procedure body, including `BEGIN ATOMIC`, is not this | lint | OKM1551 |
| Domain check or `LANGUAGE sql` function body reprints differently from the migration catalog | `okm migrate verify` (warning) | OKM1552 |
| Stale typed-SQL signature | CI | OKM1601 |
| Commit or batch outcome unknown (result never received) | runtime | OKM1401 |
| Tenant table without context | types | OKM1701 |
| Unverifiable raw SQL on tenant table | runtime | OKM1702 |
| Changing the tenant key | types + runtime | OKM1704 |
| Global table referencing tenant table | `okm check` | OKM1705 |
| Tenant index not led by the key, and prefixing is off for that index | schema, when the schema is built. Not a linter rule | OKM1706 |
| RLS with owner, superuser, or BYPASSRLS role | first scoped call | OKM1707 |
| Write, raw SQL, `call`, `listen`, or `watch` on a read-only client | call | OKM1711 |
| View role or login of a read-only client can write | first query | OKM1712 |
| `readSql` statement the server refuses | call | OKM1713 |
| `writeSql` statement that is not one write, that changes the session it runs as, or that changes another count than `expect` | call | OKM1714 |
| RLS policy missing, not forced, or not the emitted predicate | first scoped call | OKM1708 |
| `sessionSettings` name, type, value, unknown key, or missing required key | schema, `with()`, or the first statement | OKM1709 |
| Schema/driver dialect mismatch | types | OKM1801 |
| Server does not satisfy `minPostgres` | connect | OKM1802 |
| Server is older than PostgreSQL 15 | connect | OKM1803 |
| The database is a logical-replication subscriber (unsupported) | connect, or `route: "replica"` when the replica is one | OKM1957 |
| Extension builder used but not declared | build | OKM1810 |
| Declared extension unavailable on the server | plan / `okm doctor` | OKM1811 |
| Feature not in the declared versions | build | OKM1812 |
| Extension defined twice | build | OKM1813 |
| Extension downgrade, move of a non-relocatable extension, or drop with dependents | plan | OKM1814 |
| Identifier fails the rules (length, NUL, control characters, unquoted reserved word) | runtime | OKM1122 |
| Hidden field allowlisted in a filter or sort allowlist | build | OKM1123 |
| Operator does not apply to the column type | types + runtime | OKM1124 |
| View over tenant tables without the tenant key or `global` | `okm check` | OKM1820 |
| Incompatible replace needs recreate of dependents (shown, never `CASCADE`) | plan | OKM1821 |
| `REFRESH CONCURRENTLY` without a unique index | plan | OKM1822 |
| `SECURITY DEFINER` function without `search_path` | `fn()`, when the function is built. Not a linter rule | OKM1823 |
| plpgsql function without `dependsOn` | build | OKM1824 |
| Application role lacks privileges on a managed object | `okm doctor` | OKM1825 |
| Row lock on `find` outside a transaction | types + runtime | OKM1830 |
| `.replica()` on an operation that requires the primary, or inside `tx()` | types + runtime | OKM1840 |
| External object differs from the owner's exported catalog | `okm check` / `okm migrate verify` | OKM1841 |
| Foreign key across databases | `okm check` / `okm migrate verify` | OKM1842 |
| `.replica()` with no eligible replica (unhealthy, behind the session, position unavailable, none configured) | runtime | OKM1843 |
| Automatic read with `fallback: Fallback.error` and no eligible replica | runtime | OKM1844 |
| Target cannot be resolved (unknown tenant, resolver failure) | runtime / CLI | OKM1845 |
| Connection acquire timeout on an endpoint's pool | runtime | OKM1846 |
| A nested `tx()` rolled back while statements of an enclosing scope ran inside its savepoint | runtime | OKM1956 |
| Operation blocked by the protection policy on a `protected` target without `--allow-protected` | CLI / engine | OKM1850 |
| Provisioning a target that is not empty | CLI / engine | OKM1851 |
| Targets resolving to the same database differ in protection, or tenants of one `schemaPerTenant` database differ in protection | `okm check` / `okm doctor` | OKM1852 |
| Several targets configured and none named (`--target`) | CLI | OKM1853 |
| Two statements saw different backend pids (a pooler handed out a new session) | apply, seed, check | OKM1854 |
| `okm pull` or `okm import drizzle` would overwrite a file | CLI | OKM1855 |
| `okm import drizzle` cannot resolve `drizzle-orm` from the project | CLI | OKM1856 |
| `okm migrate baseline` on a target that already has OKModel history | CLI / engine | OKM1857 |
| `okm migrate baseline` when the live database does not match the model snapshot | CLI / engine | OKM1858 |
| Dialect registry refuses a feature the schema uses | `okm build` / `okm check` / `okm doctor` | OKM1860 |

## 22. Non-goals

- Identity map, unit of work, dirty tracking, lazy loading or hidden entity state. Rows are plain data; queries and transactions are explicit.
- Nested writes as the default way to write related rows. Related writes use explicit transactions or `batch`.
- An authorization framework. Tenancy and row policies isolate data; permissions belong to the application.
- An API reduced to the features every dialect shares. Dialect packages expose native features; `okmodel/sql` is an opt-in subset.
- Type constructs that do not improve DX; anything over the type budget is removed.
- A cache in the kernel.

## 23. Milestones (all 0.x)

The current record is `roadmap.md`. The prompt-by-prompt order through 0.10 is `okmodel-execution-plan.md` in git history. M1 shipped as trains 0.1 to 0.5. M2 shipped as trains 0.6 to 0.9 (D217, D286). Each train is tested and published on its own:

| Train | Scope |
|---|---|
| 0.1 Skeleton | tables and columns, catalog core, basic migrations, typed find/insert/update/delete, postgres.js and PGlite, errors, `inspect()`/`sql()` |
| 0.2 Safety | tagged operators, final safety verification, field exposure, tenancy (column), traits (`timestamps`, `archivable`), validation, relations and includes, presets, transactions, locks, cancellation |
| 0.3 Objects | extensions, functions, triggers, views, materialized views, roles and grants |
| 0.4 Migration depth | expand/contract, linter and safe rewrites, `backfill()`, `reference` data, drift with catalog hash, previous-catalog check, snapshot provisioning and its equivalence check, protected-target policy, isolation test, factories |
| 0.5 Topology | `connect({ primary, replicas })`, automatic read routing, `.primary()` and `.replica()`, candidate filtering and selection strategies, health and position probes, session read-your-writes by commit position, fallback policy, `routing` in `inspect()`, per-endpoint pools, topology conformance on real streaming replication |
| 0.6 Access | tenancy `path`, `composite`, and `rls`; column-level grants, a read-only reporting role, ownership, and the `okm_meta` grants; a read-only isolation check for views; `filters()` past the 0.5.1 operators; the deferred 0.5.x access fixes. A startup-byte report comes first. Every feature loads lazily or the step stops with numbers |
| 0.7 Query depth | tools 2, 4, 5, and 7 to 15; `versioned` and `sortable`; `morph`; `.stream()`. Conflict modes, the per-row update list, atomic operators, `wait: Wait.skip`, and `.stream()` are already specified in §5.3, §10, and §11; this train finishes what is left |
| 0.8 SQL lane | SQL builder lane; typed raw SQL with an explicit class; `explain()` and the dev inspector, including routing reasons; `okmodel/otel`; the Neon adapter; `okm driver test`; typed `fn` calls in `where` and `select`, and builder views (D271). `orderBy` and computed fields stay later |
| 0.9 Tooling | the rest of the linter and safe rewrites; `okm pull` and plpgsql dependency verification; several catalogs, `external()`, and `okm catalog export`; extension packs and `okm ext`; the GitHub Action; the programmatic schema API; `okm import drizzle`; the M2 gate |


| Milestone | Scope |
|---|---|
| **M0 — Spikes** | section 24 |
| **M1 — Thin Postgres slice** | `okmodel/pg` column types and codecs; `table()`, `schema()`, `Register`; `timestamps`, `archivable` (column strategy, full archive contract); tenancy `column` + `global`; validation; protected fields; tagged operators and runtime identifier checks; `connect()` with postgres.js and PGlite adapters; reading (find, one, page, count, exists, include, `.required()`) and writing (insert with conflict modes, update, `delete`, `archive`, `restore`); tools 1, 3, 6; `OkmError` with categories; transactions and `batch`; migrations (plan with declared renames, classification, core linter rules, apply, drift); testing with the isolation check; namespace-qualified identity with template support, named migration targets (`targets`, `--target`) with the resolver, atomic-per-migration apply with checkpoints, resume and the per-target lock, forward-only migrations, `okm migrate status`, and the protected-target policy, the Target / Topology / Endpoint / Pool / Router runtime with one pool per endpoint and connection affinity for transactions, `connect()` with a string or a topology, automatic read routing with `.primary()` / `.replica()`, replica selection and session read-your-writes by commit position, the atomic `batch` contract in the Driver contract, snapshot provisioning with `reference` data; catalog object contract with functions, triggers, views and materialized views (create/replace/drop, index ownership, `refresh` declaration, populate as a planned data step, dependency ordering, ownership, drift, typed calls and queries, view tenancy), `roles` with default privileges, `backfill()`, `{ signal, timeout }`, row locks on `find`, `.sensitive()`; extensions (`extension()` contract, lifecycle, drift, `citext`, `pg_trgm`, project-defined extensions, declare-only); CLI core; `inspect()`, `sql()` and fingerprints; final safety verification; small-API semantics and the conformance suite for both adapters; migration verification. Proven by a small reference app before M2 starts |
| **M2 — Depth** | Four trains (D217). **0.6 Access:** tenancy `path`, `composite`, `rls` (RLS with a non-owner role, end to end, moved from the 0.3 roles gate); fine-grained grants, including column-level grants; ownership states; `filters()` completion. **0.7 Query depth:** `versioned`, `sortable`; tools 2, 4, 5, 7–15; `.stream()`; `morph`. **0.8 SQL lane:** SQL builder lane; typed raw SQL; dev inspector; `explain()`; `okmodel/otel` (OpenTelemetry `db.*` conventions, fingerprint as query summary); Neon adapter; `okm driver test`. `okmodel/pg/pg` and `okmodel/pg/bun` shipped in 0.2 (D156). **0.9 Tooling:** full linter and safe rewrites; `okm pull` for database objects and plpgsql dependency verification on a scratch database; several catalogs on one database, `external()`, `okm catalog export`; extension packs (`ltree`, `hstore`, `unaccent`, `btree_gist`, `btree_gin`, `fuzzystrmatch`, `pgcrypto`; `vector` deferred, D281), npm definitions, `okm ext`; an official GitHub Action (classification, locks and catalog conflicts as a PR comment); programmatic schema API; `okm import drizzle` |
| **M3 — MySQL and MariaDB** | `okmodel/mysql`, mysql2 adapter, MariaDB differences, generated-column partial uniques, `auditable`; PostGIS pack |
| **M4 — SQLite** | `okmodel/sqlite`, `okmodel/sql`, SQLite adapters (D1 as a batch-mode adapter) |
| **M5 — Hardening** | studio, published budgets and benchmarks, complete docs, codemods for all 0.x breaks, schema-per-tenant and database-per-tenant strategies with the multi-target `TargetRunner`, `tenancy.registry`, target resolution with credential rotation and pool caps, tenant provisioning, and rollout control (`--class`, `--canary`, `--concurrency`, `--max-failures`, contract gating, second pass) |
| **1.0 gate** | OKE's `store.sql` running on OKModel in production and at least one other real app; published type budgets and benchmarks; stability policy; a second maintainer |

## 24. M0 spikes

M0 validates and measures the architecture; it is not another API redesign round. Every finding is classified as one of: correctness bug, specification contradiction, measurable DX problem, measurable performance problem, or genuinely missing capability. New API surface is not added because an edge case can be imagined. Priorities: object identity and dependencies (overloads, views, materialized-view lifecycle, function and trigger dependencies), deterministic hashes, migration ordering, diffing and introspection, final safety verification, statement-count guarantees, snapshot consistency, archive and restore correctness, driver conformance, compile-time and runtime overhead.

| Spike | Pass condition |
|---|---|
| Row-type strategy: inferred vs emitted `.okm/types.d.ts` | the faster one under the type measurement (D114) on the 200-table fixture becomes the default; ceilings recorded |
| `Register` across table files | autocomplete works on TypeScript 7 without circularity errors, or fall back to emitted names |
| Tagged operators | readable errors, no measurable type cost versus object operators |
| Generics suite | `Crud<N>`, `TablesWith`, `TablesWithColumn` compile without casts |
| Capability gating | readable OKM1812, no measurable type cost |
| Composite tenant FKs + tenant-scoped uniques | generated DDL correct; `EXPLAIN` uses tenant-leading indexes |
| `archivable` | column strategy: cascade, `archiveId` provenance, parent rule and unique conflicts on Postgres; table strategy: measure whether archived snapshots can follow migrations |
| Error mapping | constraint → fields and reason correct on 20 cases for postgres.js and PGlite |
| Single-statement includes | `EXPLAIN` shows index use on a realistic schema |
| Fixtures | 10/50/200/500 tables plus a realistic multi-tenant fixture; hover and error-message snapshots |
| Compile and runtime overhead | query build time and runtime overhead measured against direct postgres.js calls; ceilings recorded |
| Final safety verification | property tests: random compositions of presets, traits and filters never reach a tenant table without the tenant predicate | `safety.property` |
| Extension type inference | inference from `extension()` definitions stays within the type budget on a fixture with 10+ extensions and 200 tables; otherwise simplify the contract before freezing it |
| Extension introspection | the CI introspector produces definitions for pgvector, pg_trgm, ltree and PostGIS on Postgres 15–18 containers that type-check and emit correct SQL; naming of symbolic operators (`%`, `<->`, `<=>`) |
| Extension lifecycle | add, upgrade, drop, dependency refusal and `generate` → `push` verified on those containers |
| Catalog object family | model table, column, index, constraint, sequence, extension, view, materialized view, function, trigger, policy, domain and a partitioned table with partitions on the one contract; verify overload identity, deterministic hashes, drop-and-recreate of a view around a column change, ordered create and drop of table → trigger → function → type, scratch-database round trip reading `pg_depend`, 63-character identifier hashing, `DEFERRABLE` constraints, `NULLS NOT DISTINCT`. The catalog contract is frozen only after this passes |
| Roles and grants | migration role and application role: the application role connects and reads and writes tables and views created by later migrations through default privileges, and is refused on an object that was never granted. RLS with a non-owner role is M2 |
| Cancellation | `signal` cancels a running statement on postgres.js and PGlite; behavior on drivers without `cancel` |
| Capability matrix | postgres.js and PGlite against every declared capability: the registry ↔ test link holds, undeclared capabilities are gated in types and fail clearly at runtime, and the compatibility table is generated from the results |
| Namespace identity | `(namespace, name)` with static and template namespaces through snapshot, diff and plan; two catalogs in one database with an external reference and catalog export |
| Replica routing | on a primary with two replicas: automatic read routing, no operation that requires the primary ever reaches a replica (property test over writes, `batch`, locking reads, advisory locks, `tx()`), `.primary()`, strict `.replica()`, internal read-only transactions (`rls` `set_config`, snapshot reads) on a replica, one endpoint per operation, decision and reason visible in `inspect()` |
| Replica selection | health filtering and recovery, weighted distribution within tolerance, `leastConnections` under skewed load, `latencyAware` with injected latency, lag-aware eligibility, replica failure under load, primary fallback, strict failure (OKM1843), `fallback: Fallback.error` (OKM1844), custom `select` |
| Connection pools | independent pool per endpoint (primary and each replica), acquire and release without leaks, transaction affinity (property test: every statement of a transaction, its savepoints and its batches share one connection), pool exhaustion (OKM1846, no spill into another endpoint), `reserve()` on postgres.js and PGlite |
| Commit position | on real streaming replication, verify the mechanism itself: `pg_current_wal_insert_lsn()` read after commit is at or beyond the commit LSN (compare with `pg_current_wal_lsn()`, with `synchronous_commit` on and off); single write, several writes, transaction commit, `batch`; replica caught up, behind (replay paused), all behind; monotonic replay-position cache is a sound lower bound; position read failing after commit; capability unavailable (provider without the functions or privileges); fallback; strict `.replica()`; measured cost (extra statement) and extra fallback rate under write load; time-lag computation on an idle primary |
| Target and connection | Target ≠ connection: resolver-based resolution, database-per-tenant, tenant registry resolution, credential rotation mid-run (re-resolve once, pool replaced), 200 tenants under a pool cap with LRU eviction, property test that plans and run state contain no connection details |
| Target runner | one catalog applied to 3 schemas and 3 databases: bounded concurrency, checkpoint, partial failure, resume, per-tenant compatibility, per-target history |
| Migration failure and resume | a failing transactional step rolls the migration back; a failing non-transactional step (concurrent index) stops at its checkpoint, drops the invalid index before returning (or names it and `DROP INDEX CONCURRENTLY` when the drop fails), a later apply still drops one that remains and rebuilds it, and repeats nothing finished; two concurrent applies: the second fails with OKM1522; forward-only recovery by a new migration |
| Rollout control | 3 schemas and 3 databases: `--canary`, `--class`, concurrency defaults, `--max-failures` halting a migration that breaks every tenant, contract gating (the shared step waits for every tenant), the second pass for a tenant created mid-run, `okm migrate status` states |
| Preview and rehearsal | preview from the snapshot on an empty database (time measured, catalog equal to replayed history); rehearsal of pending migrations on a clone of a populated database with per-step durations and locks; OKM1852 aliasing guard; OKM1853 when several targets exist |
| Provisioning | empty schema and empty database → current snapshot → head, equal to a fully migrated target (introspect, normalise, compare) under schema-per-tenant and database-per-tenant; no expand, backfill or contract step replayed; `reference` rows present; the snapshot is valid from empty (`migrate verify`); a non-empty target is refused (OKM1851) |
| Protected targets | one policy test over every operation class × protected and unprotected, through the CLI, the engine, `backfill()`, `okm seed`, the runner and `provision`; per-target failure isolation |
| Batch atomicity | on every adapter (postgres.js, PGlite, and a batch-mode harness adapter over a real database; Neon in M2, D1 in M4): all-or-nothing on success and on failure at each position, failure index, deferred constraints, cancellation, timeout, batch inside `tx()` on a savepoint, connection killed mid-batch (`outcome_unknown`), sequences not rolled back |
| Migration round trip | property test: random catalog pairs A→B; the plan applied to A on real Postgres introspects to exactly B; dependency-aware recreate holds |
| Cold start and size | `schema()` build time on the 200-table fixture versus loading `.okm/catalog.json`; core size budget recorded |
| Decision gate | after M0: if inferred row types exceed the budget, emitted types become the default; the catalog contract is frozen only after the catalog-object spike passes |

**M0 outcome.** The spikes ran in P03–P08B and the evidence is `docs/m0-findings.md` (68 findings). The decision gate passed: findings that needed a decision became D116–D127 and are applied in this draft; the rest are implementation tasks in the plan. Emitted row types are the default (D120), the catalog contract is frozen (D116), and ceilings and first size budgets are recorded in D127 (core hashing is pure-TypeScript SHA-256 in L0, no `Bun` or Node globals).

## 25. Deferred directions (not scheduled)

The architecture keeps these possible; none is planned:

- A physical plan optimizer choosing include strategies from cardinality and observed performance.
- Schema modules: reusable domain packages with tables, traits and migrations (`group()` reserves the shape).
- Application impact analysis (`okm impact users.email`) from fingerprints and static references, reporting known, observed and unverifiable usages.
- Performance analysis (`okm analyze`) combining fingerprints, EXPLAIN and metadata; it suggests, never applies.
- A cache module with precise invalidation from fingerprints, table dependencies and `afterCommit`.
- Procedures, aggregates, operators, casts, partitions and foreign tables as catalog objects (the contract accommodates them; partitions are modelled in the M0 spike). Event triggers are in the catalog (D359).
- Tenant export and erasure (`tenant.export()`, `tenant.erase()`): the catalog knows tenant tables and the FK graph, so it computes ordering and verifies that no orphan or foreign row remains; `DROP SCHEMA` under schema-per-tenant. Planned after 1.0.
- Shard routing as a tenancy strategy.
- Carrying a session's write position across processes (a cookie or header) for read-your-writes across servers.
- A consistent-snapshot read-only `batch`.
- An MCP server for coding agents (read-only by default: catalog, `explain`, migration plans without apply), as a separate package outside the core; not scheduled.
