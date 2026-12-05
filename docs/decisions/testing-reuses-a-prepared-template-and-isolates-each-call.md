# testing-reuses-a-prepared-template-and-isolates-each-call — Testing reuses a prepared template and isolates each call

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`testing()` on PGlite started a new database and applied the catalog on every call. On a 22-table schema (87 catalog statements) the apply is 74 ms of a call that takes about 1.1 s. The rest is PGlite's own start, including `initdb`, so a project with many test files paid about one second for each. `testing()` now keeps one prepared template per process, and a later call starts from it. The signature is unchanged and no option is added. Every call still returns a database no other call shares.

**Design.** The first call for a key applies the catalog and the extensions, runs `CHECKPOINT`, takes one uncompressed `dumpDataDir()`, and then hands its own database to the caller. A later call with the same key starts a new PGlite with `loadDataDir` from that dump. It skips `initdb` and the catalog. The dump is taken before the caller sees the database, so nothing the caller writes reaches it. Nothing is written to disk. The dump stays in memory until the process exits, and `close()` releases only the copy.

**Key.** The catalog hash and the sorted extension names. The PGlite build is part of the key by where the store lives: it is a module-level slot in the adapter, so two PGlite builds in one process do not share a dump. PGlite 0.6.1 exports no version value and no `package.json` entry, so a version string was not available.

**Hook.** `open()` from `okmodel/pg/pglite` already had `prepareExtensions`, which `testing()` calls before the database starts. It gains one more, `prepareTemplate(key)`, which returns a ticket (`dump`, `publish()`, `abandon()`). It is not a public export and not an option. Only a pool that keeps its data in `memory://` and has not run a statement takes part. A pool with a data directory, a pool already in use, `migrate: false`, and every driver without the hook apply the catalog on each call, as before.

**Single flight.** The store holds one slot per key. A call that arrives while the first is applying waits for that slot. If the first call fails before it publishes, or its pool closes first, it gives the key up, and a waiting call builds the template itself. Without that, a failed first call would leave every later call waiting. A dump that cannot be taken is not an error for the caller: the key is given up and the next call builds.

**`clone()`.** Compared once, end to end. `clone()` copies a live instance by proxying its file system, so the template would be a retained running PGlite and not a dump. Later calls: median 179.5 ms (170 to 198, n = 10) against 195 ms (160 to 213, n = 10) for `loadDataDir`. First call: 1,731 ms (1,614 to 1,879, 10 cold processes) against 1,642 ms (1,469 to 1,857). It needs a second instance in the first call, and the template holds about 210 MB resident, which is over the 60 MB limit for the retained template. The dump is kept.

**What is shared and what is not.** The dump is shared and read only. Rows, sequence values, roles, database settings, and row-security flags written in one database are invisible to every other database, including the first. Tests on real PGlite cover two copies and the original for each of those, extensions (pgvector), and the row-security flags for each fixture variant. They also cover two calls where the second arrives during the first one's apply, a first call that fails while another waits, a changed catalog, and `close()` of one copy.

**Measured**, 22 tables, PGlite 0.6.1, Bun 1.4.4, end to end through `testing()`, medians with the range:

| | Before | After |
| --- | --- | --- |
| First call, 10 cold processes | 1,562 ms (1,378 to 1,725) | 1,642 ms (1,469 to 1,857), +5.1% |
| Calls 2 to 11 of one process, n = 10 | 1,067 ms (1,027 to 1,233) | 195 ms (160 to 213), 18% |
| Memory per additional open database, 16 held, 3 runs | 217.0, 220.1, 222.3 MB | 206.7, 207.1, 208.0 MB |
| Retained dump | none | 41,777,664 bytes (39.8 MiB) |

Memory is released on `close()`: after 16 databases are closed, resident memory falls from about 3.5 GB to 250 to 262 MB, against 239 to 241 MB on the code before the change. The difference is about the size of the retained dump. The tarball is 1,697,277 bytes before and 1,706,582 after (`npm pack --dry-run --json` after `bun run build`). The PGlite connect entry is 19,043 minified bytes before and 19,836 after, because `prepareTemplate` is in `open()`. The feature-less app graph and the single-file connect bundle are byte for byte the same. Cold import medians (n = 10) of `okmodel/testing` are 7.3 ms before and 7.7 ms after, and of `okmodel/pg/pglite` 4.2 and 4.1 ms. The samples are small and from one machine, so they indicate size and not a bound.

**Limits.** The first call is slower by the cost of the checkpoint and the dump. A first call that is also the last in its process pays for a dump nobody uses. A catalog that changes between calls builds a new template, and the earlier one stays in memory for the process, so a process that opens many different catalogs holds one dump for each.

No public type, error code, or error kind changes. No catalog hash change. Nothing is breaking.
