<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/omqkhafi/okmodel/main/site/public/okm-white.svg" />
    <img alt="OKModel" src="https://raw.githubusercontent.com/omqkhafi/okmodel/main/site/public/okm.svg" width="220" />
  </picture>
</p>

<p align="center">
  <em>okmodel is a TypeScript ORM for PostgreSQL 15 and later; tested on 15 to 19 with no runtime dependencies.</em>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/okmodel"><img alt="npm" src="https://img.shields.io/npm/v/okmodel?style=flat-square" /></a>
  <a href="https://www.apache.org/licenses/LICENSE-2.0"><img alt="Apache-2.0" src="https://img.shields.io/npm/l/okmodel?style=flat-square" /></a>
  <a href="https://www.postgresql.org"><img alt="PostgreSQL 15 and later" src="https://img.shields.io/badge/PostgreSQL-15%20and%20later-336791?style=flat-square&logo=postgresql&logoColor=white" /></a>
  <a href="https://github.com/omqkhafi/okmodel/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/omqkhafi/okmodel/ci.yml?branch=main&label=CI&style=flat-square" /></a>
</p>

<!-- docs-constants -->

okmodel 0.11.1. PostgreSQL 15 and later; tested on 15 to 19. 5 tested majors. 154 registry features.
<!-- /docs-constants -->

<!-- docs-support -->

| Engine     | Minimum | Tested   |
| ---------- | ------- | -------- |
| PostgreSQL | 15+     | 15 to 19 |

<!-- /docs-support -->

## Install

```sh
bun add okmodel
```

The sample below imports postgres.js (`bun add postgres`). Bun 1.4.4 and Node 22.18 are the oldest versions of those runtimes this package accepts; `okmodel/pg/bun` refuses an older Bun with OKM1947.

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

## What you get

- One schema for the client types, the migration, and the drift check.
- Reads need a limit, and writes need a filter, unless you opt out.
- postgres.js, node-postgres, Bun.sql, PGlite, and Neon are the connect drivers.

## Limits

- Node 22 and 24 have no `Temporal`. On them a `timestamptz` partition stops with OKM1932, and `defaults: { time: "temporal" }` stops with OKM1210, until `temporal-polyfill` is assigned to `globalThis.Temporal`. Node 26 and Bun 1.4 have it.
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
