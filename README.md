<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omqkhafi/okmodel/main/site/public/okm-white.svg" />
    <img alt="OKModel" src="https://raw.githubusercontent.com/omqkhafi/okmodel/main/site/public/okm.svg" width="220" />
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/okmodel"><img alt="npm" src="https://img.shields.io/npm/v/okmodel?style=flat-square" /></a>
  <a href="https://www.apache.org/licenses/LICENSE-2.0"><img alt="Apache-2.0" src="https://img.shields.io/npm/l/okmodel?style=flat-square" /></a>
  <a href="https://www.postgresql.org"><img alt="PostgreSQL 15 and later" src="https://img.shields.io/badge/PostgreSQL-15%20and%20later-336791?style=flat-square&logo=postgresql&logoColor=white" /></a>
  <a href="https://github.com/omqkhafi/okmodel/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/omqkhafi/okmodel/ci.yml?branch=main&label=CI&style=flat-square" /></a>
</p>

<p align="center">
  <em>OKModel turns SQL into TypeScript with real tools for the whole data layer: PostgreSQL first, more engines coming.</em>
</p>

OKModel turns SQL into TypeScript, with real tools that cover the whole data layer. PostgreSQL is what works today. MySQL, MariaDB, and SQLite are planned, in that order. Describe each table once and get typed queries, migration SQL you can review, and a check for drift against the live database. It refuses the calls that cause outages: a read with no limit, an update with no where, and a migration that cannot get its lock. It has no runtime dependencies.

## Support

<!-- docs-constants -->

okmodel 0.11.2. PostgreSQL 15 and later; tested on 15 to 19. 5 tested majors. 154 registry features.
<!-- /docs-constants -->

<!-- docs-support -->

| Engine or runtime         | Minimum                                                          | Tested                       |
| ------------------------- | ---------------------------------------------------------------- | ---------------------------- |
| PostgreSQL                | 15+                                                              | 15 to 19                     |
| Bun                       | 1.4.4+                                                           | 1.4.4                        |
| Node.js                   | 22.18+                                                           | 22, 24, 26 (portable checks) |
| Cloudflare Workers (Neon) | nodejs_compat                                                    | Miniflare                    |
| Deno                      | [not supported](https://okm.omqkhafi.dev/docs/start/why-okmodel) | not run                      |

| Driver          | Import                  | Minimum    | Tested           |
| --------------- | ----------------------- | ---------- | ---------------- |
| postgres.js     | `okmodel/pg/postgresjs` | 4.2.0      | 4.2.0            |
| node-postgres   | `okmodel/pg/pg`         | 8.16.0     | 8.16.0 to 8.23.1 |
| Bun.sql         | `okmodel/pg/bun`        | Bun 1.4.4+ | Bun 1.4.4        |
| PGlite          | `okmodel/pg/pglite`     | 0.6.1      | 0.6.1            |
| Neon serverless | `okmodel/pg/neon`       | 1.2.1      | 1.2.1 to 1.2.2   |

<!-- /docs-support -->

PostgreSQL is the only engine that ships today. MySQL, MariaDB, and SQLite are planned, in that order, with no date; the [roadmap](#roadmap) says what is and is not built. Each driver is an optional peer, and [Compatibility](https://okm.omqkhafi.dev/docs/reference/compatibility#where-it-ran) lists every target a run covered.

## Why OKModel

- **One schema for types, migrations, and drift.** The client types, the migration SQL, and the `okm check` drift check all come from the one table definition. [The schema is the catalog](https://okm.omqkhafi.dev/docs/concepts/the-schema-is-the-catalog)
- **Guard rails on reads and writes.** A read needs a limit and a write needs a filter, unless you opt out. [The safety model](https://okm.omqkhafi.dev/docs/concepts/the-safety-model)
- **Migrations that respect production.** Indexes are built concurrently, constraints are added `NOT VALID` and then validated, and a step that waits on a lock names the session that holds it. [Waiting for locks](https://okm.omqkhafi.dev/docs/migrations/waiting-for-locks)
- **Tenant isolation declared in the schema.** A table is isolated unless you mark it shared. [Tenant isolation](https://okm.omqkhafi.dev/docs/concepts/tenant-isolation)
- **PostgreSQL features, not a lowest common denominator.** Partitions, `LISTEN` and change feeds, search, pgvector, and extensions. [PostgreSQL coverage](https://okm.omqkhafi.dev/docs/reference/postgresql-coverage)
- **No runtime dependencies.** Each driver is an optional peer, so installing OKModel adds only the driver you choose. [Drivers](https://okm.omqkhafi.dev/docs/operate/drivers)

## Install

```sh
bun add okmodel postgres
```

`postgres` is postgres.js. The table above lists the other drivers, and [Installation](https://okm.omqkhafi.dev/docs/start/installation) has the steps for each.

## 30 seconds

`schema.ts`:

```ts
import { schema, table, t } from "okmodel/pg";

export const notes = table("notes", {
  id: t.id(),
  title: t.text(),
});

export default schema({ tables: [notes] });
```

`okmodel.config.ts`:

```ts
import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: process.env.DATABASE_URL!,
});
```

```sh
bunx okm generate init
bunx okm migrate apply
```

`db.ts`:

```ts
import { connect } from "okmodel/pg/postgresjs";
import schema from "./schema.ts";

export const db = connect(process.env.DATABASE_URL!, { schema });
```

`query.ts`:

```ts
import { db } from "./db.ts";

const note = await db.notes.insert({ title: "Hello OKModel" });
console.log(note.id);
console.log(note.title);
await db.close();
```

## Roadmap

Only PostgreSQL ships today. A planned item has no date and no version, and none of the planned engines works in part. [docs/roadmap.md](https://github.com/omqkhafi/okmodel/blob/main/docs/roadmap.md) is the record.

Shipped in 0.12:

- [x] One schema for types, migrations, and drift checks (`okm check`)
- [x] Refused unbounded reads and unfiltered writes
- [x] Tenant isolation on the schema
- [x] Lock-aware migrations
- [x] Five drivers: postgres.js, node-postgres, Bun.sql, PGlite, and Neon serverless
- [x] Partitioning: range, list, hash, expression keys, sub-partitions, and typed row moves
- [x] `watch()` change feeds with per-row handlers, and `listen()`
- [x] A transaction whose outcome is unknown can be resolved from the server
- [x] One `ssl` option and closed connection URLs
- [x] Table storage options: `unlogged`, `fillfactor`, and autovacuum
- [x] Search: trigram distance, headlines, and pgvector
- [x] `okm import drizzle`
- [x] `testing()` on PGlite
- [x] Agent support: `llms.txt`, `okm init --agents`, and skills

Planned, engines first and in this order:

- [ ] MySQL
- [ ] MariaDB
- [ ] SQLite
- [ ] More engines after those, each on the same engine-neutral core
- [ ] A typed `MERGE`
- [ ] `ignoreSelf` for `watch()` handlers
- [ ] Runtime routing with `dbFor(name)` for a database per tenant
- [ ] A verified run on Amazon RDS

## Limits

- Node 22 and 24 have no `Temporal`. On them a `timestamptz` partition stops with OKM1932, and `defaults: { time: "temporal" }` stops with OKM1210, until `temporal-polyfill` is assigned to `globalThis.Temporal`. Node 26 and Bun 1.4 have it. [Installation](https://okm.omqkhafi.dev/docs/start/installation) has the detail.
- Behind a transaction-mode pooler, a namespace client is claimed for two layouts only. [Several catalogs](https://okm.omqkhafi.dev/docs/schema/several-catalogs) names them.
- Cost: one QA run on one Linux container (Bun, postgres.js, local PostgreSQL 18, small samples, indicative only) read 100,000 rows in 166 ms with `find` and 88 ms with raw postgres.js, and stored a 2,645,788-byte catalog snapshot at 200 tables. [What it costs](https://okm.omqkhafi.dev/docs/concepts/how-okmodel-works#what-it-costs) has the rest.
- A run in this repository covered Docker PostgreSQL, PGlite, PgBouncer 1.26.1 in transaction mode, postgres.js, node-postgres, Bun.sql, and the Neon serverless client over WebSocket. Amazon RDS, the Neon service, Supabase, and every other host are not verified: no run, no claim. [Compatibility](https://okm.omqkhafi.dev/docs/reference/compatibility#where-it-ran) has the table.

## Learn

The three-step path is a first query, a schema and its first migration, then the production check: [Learning path](https://okm.omqkhafi.dev/docs/start#learning-path).

## For agents

The handbook as markdown is [llms.txt](https://okm.omqkhafi.dev/llms.txt). `bunx okm init --agents` writes the project notes from the installed package. `bunx skills add omqkhafi/okmodel` installs the same skill from the repository, and [the skills page](https://okm.omqkhafi.dev/docs/ai/skills) says when to use which route.

## Docs

- [Documentation](https://okm.omqkhafi.dev/docs)
- [Changelog](https://okm.omqkhafi.dev/changelog)
- [PostgreSQL coverage](https://okm.omqkhafi.dev/docs/reference/postgresql-coverage)
- [Compatibility](https://okm.omqkhafi.dev/docs/reference/compatibility)

## License

Apache-2.0
