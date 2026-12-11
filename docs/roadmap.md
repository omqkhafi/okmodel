# Roadmap

The prompt-by-prompt record through 0.10 is `okmodel-execution-plan.md` in git history. This file is the current record. Progress stays on the GitHub project (D149). The spec is `okmodel-api-design.md`.

## 0.11

PostgreSQL coverage:

- Indexes, foreign keys, sequences and numbering, comments, and generated columns.
- Typed views, row-level security policies, and grants and roles.
- Composite and range types, exclusions, and temporal keys.
- Procedures, event triggers, and partitions.
- pgvector and `okmodel/expr`.

Also in 0.11:

- Fleet migrations.
- LISTEN/NOTIFY `watch`, with the durable feed.
- The docs architecture.
- The agent skill install paths.

## Next

- Runtime routing `dbFor(name)` for database per tenant, as its own unit.
- The okengine rework onto OKM.
- Docs versions with a selector, banners, and a `next` preview, after 0.11.
- Verifying RDS.
- Other engines behind the `ENGINES` map, in this order: MySQL, MariaDB, SQLite, then more. Only PostgreSQL ships. A dialect from outside waits for the core split (`decision:the-engine-order-is-postgresql-mysql-mariadb-sqlite`).
- A typed `MERGE`.
- `ignoreSelf` for `watch()` handlers.

## Out

CDC, row images, exactly-once delivery for external systems, and a queue product.
