# Roadmap

The prompt-by-prompt record through 0.10 is `okmodel-execution-plan.md` in git history. This file is the current record. Progress stays on the GitHub project (D149). The spec is `okmodel-api-design.md`.

## 0.12

The breaking release.

- One spelling per idea: a renamed or removed form is OKM1120 and the fix names the new one, a key a call does not take is refused, and closed value sets with meaning are frozen constants (`decision:one-spelling-per-idea-and-no-silent-form`).
- The class guard on protected targets: apply uses the stronger of a step's header class and its SQL class, an `ALTER TABLE` is read one action at a time, and one SQL lexer reads comments, strings, identifiers, escapes, and dollar tags the way PostgreSQL does. One apply lock covers a database.
- Outcome-unknown writes and stopped transactions: a lost reply on a single write is OKM1402, `tx({ onLostCommit })` can resolve a lost `COMMIT` from the server, and a cancelled or timed-out transaction never runs, or closes its connection when a statement is still running.
- The named watch: `watch(name, handler)` with per-row handlers, `read()`, and `From`.
- Partitions: expression keys, one-level sub-partitions, typed bounds, typed row moves, and an honest `okm pull`.
- The handbook sweep: 85 pages marked "Changed in 0.12", and no page that teaches a removed spelling.
- `okmodel/pg` entry changes: `watch`, `listen`, `partition`, `composite`, `range`, `topology`, `named`, `lock`, and `okmodel/calls` are entries you import, the bare column-builder exports and `okmodel/pg/citext`, `btree_gin`, and `btree_gist` are gone, and a featureless app loads fewer files.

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

- The SQL hash in `okm_history`, so apply and status catch an edited applied migration file and a deleted first file.
- A read-only probe for `okm check --target replica`, so a hot standby can be checked.
- `COPY`.
- A typed `MERGE`.
- Logical decoding.
- A collation API.
- Typed read decoding.
- The startup diet: the featureless startup graph is about a third larger than in 0.11.2.
- Numbering the 155 `invalid` error sites whose `error.code` is the kind word.
- The kernel and engine split, before MySQL (a dialect from outside waits for it).
- The okengine rework onto OKM.
- Runtime routing `dbFor(name)` for database per tenant, as its own unit.
- Docs versions with a selector, banners, and a `next` preview.
- Verifying RDS.
- Other engines behind the `ENGINES` map, in this order: MySQL, MariaDB, SQLite, then more. Only PostgreSQL ships (`decision:the-engine-order-is-postgresql-mysql-mariadb-sqlite`).
- `ignoreSelf` for `watch()` handlers.

## Out

CDC, row images, exactly-once delivery for external systems, and a queue product.
