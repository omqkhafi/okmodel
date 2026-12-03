# import-drizzle-keeps-export-and-foreign-key-names — Import drizzle keeps export and foreign key names

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm import drizzle` and `okm pull` now name what they write the way the model reads it back, so `okm generate init` and `okm migrate baseline` plan nothing for a database `drizzle-kit` or `okm pull` made.

A table that is a direct export of the schema module keeps that export name. Drizzle 1.0.0-rc returns a plain object from `defineRelations`, and the importer descends into plain objects, so it named every table inside it `relations`. The importer now visits the direct table exports first, then descends. A table that only a nested object holds still takes the name of the export that holds it.

An imported foreign key carries the name Drizzle gives it, and `table()` stores it as a named key when it is not `{table}_{columns}_fkey`. A name the author gave to `foreignKey({ name })` is kept. Otherwise the name is built from SQL names: `{table}_{columns}_{parent}_{columns}_fk` on drizzle-orm 0.45, and `_fkey` on 1.0.0-rc, where `isNameExplicit()` is the mark of that line. `getName()` is not used for the default. On 0.45 it spells the TypeScript properties, and `drizzle-kit generate` swaps in the SQL names when `casing` is set. On 1.0.0-rc it still answers `_fk`. A name over 63 bytes is clipped as Postgres clips it, except an unnamed key on 1.0.0-rc, which drizzle-kit shortens itself to `{table}_{hash}_fkey` (or `{hash}_fkey` for a long table name). The importer computes that hash the way drizzle-kit does.

Unique, primary key, and check names are not carried. `table()` has no option for them: a unique is `{table}_{columns}_key`, a primary key `{table}_pkey`, and a check `{table}_{key}_check`, and `okm pull` of a database that names them otherwise has the same limit. A 0.45 `.unique()` (`_unique`) and a composite primary key (`_pk`), and any name chosen with `unique(name)`, `primaryKey({ name })`, or `check(name, ...)` that is not the generated spelling, baseline as a `rename-constraint` step. 1.0.0-rc names the same keys `{table}_{columns}_key` and `{table}_pkey` unless the author chose a name.

A check expression on 1.0.0-rc is read. Its `StringChunk` keeps the text in a string, not an array, so every check was listed as not imported. Only a `StringChunk` is read that way, because a bound parameter has a `value` too.

`okm pull` writes `references.table` of a named foreign key as the emitted table key, the same key `.references()` takes. It wrote the SQL name, which is the key only when no casing renames the table. With `--casing snake` the parent is `userProfiles` and `user_profiles` matched no table, so the key compiled to nothing and baseline planned `drop constraint`. Composite, named self-referencing, and tenant keys share that line. No other place in `pull-emit.ts` writes a table name that `table()` reads as a key.

**Breaking.** None. The catalog hash of an imported schema changes only where a foreign key now has the name Drizzle gave it.
