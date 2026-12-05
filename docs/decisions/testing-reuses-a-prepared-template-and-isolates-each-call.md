# testing-reuses-a-prepared-template-and-isolates-each-call — Testing reuses a prepared template and isolates each call

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`testing()` on PGlite started a database and applied the catalog on every call. On a 22-table schema (87 catalog statements) the apply is 74 ms of a call that takes about 1.1 s. The rest is PGlite's own start, including `initdb`, so a project with many test files paid about one second for each. `testing()` now starts a later call from a dump of a prepared database. The signature is unchanged and no option is added. Every call still returns a database no other call shares.

**What is kept.** A dump of a prepared data directory is 41,777,664 bytes for the 22-table schema. `bun test` runs every file in one process, and a project can have a different small schema in each file, so a dump kept for every catalog would hold about 40 MB for each file and never reuse it. A dump is therefore kept only for a key that repeats, and at most three are kept.

- The first claim of a key applies the catalog and keeps nothing. The key is remembered as a string. It costs what it cost before.
- The second claim applies the catalog, runs `CHECKPOINT`, takes one uncompressed `dumpDataDir()` before it returns the database, and keeps the dump.
- The third and later claims start a new PGlite with `loadDataDir` from the dump. They skip `initdb` and the catalog.
- Keeping a fourth dump drops the one claimed longest ago. A claim marks its key as just used. A dropped key stays remembered, so its next claim is a second claim: it applies the catalog and keeps its dump again.
- The numbers are the constants `MAX_RETAINED` (3) and a rule of two claims. `retainedTemplates()` counts the dumps kept, and a test pins the constant. There is no option.
- Nothing is written to disk. The dumps live in memory until the process exits or the key is dropped. `close()` releases only the database.

A database that started from a dump keeps working when its dump is dropped, and so does a claim that already holds the dump: both have copied it by then or hold the `Blob`, and neither refers back to the store.

**Key.** The catalog hash and the sorted extension names. The PGlite build is part of the key by where the store lives: it is a module-level slot in the adapter, so two PGlite builds in one process do not share a dump. PGlite 0.6.1 exports no version value and no `package.json` entry, so a version string was not available.

**Hook.** `open()` from `okmodel/pg/pglite` already had `prepareExtensions`, which `testing()` calls before the database starts. It gains one more, `prepareTemplate(key)`, which returns a ticket (`dump`, `publish()`, `abandon()`). It is not a public export and not an option. Only a pool that keeps its data in `memory://` and has not run a statement takes part. A pool with a data directory, a pool already in use, `migrate: false`, and every driver without the hook apply the catalog on each call, as before.

**Single flight.** The claim that publishes is the only one other claims wait for. A claim of the same key that arrives while the second claim is applying waits for its dump and applies nothing. If that claim fails before it publishes, or its pool closes first, it gives the key up, and a waiting claim builds and publishes itself. Without that, a failed claim would leave every later claim waiting. A dump that cannot be taken is not an error for the caller: the key is given up and the next claim builds. Two first claims that overlap both build, because neither publishes.

**`clone()`.** Compared once, end to end, on the design that took the dump on the first call. `clone()` copies a live instance by proxying its file system, so the template would be a retained running PGlite and not a dump. Later calls: median 179.5 ms (170 to 198, n = 10) against 195 ms (160 to 213, n = 10) for `loadDataDir`. First call: 1,731 ms (1,614 to 1,879, 10 cold processes) against 1,642 ms (1,469 to 1,857). It needs a second instance in the first call, and the template holds about 210 MB resident, which is over the 60 MB limit for the retained template. The dump is kept.

**What is shared and what is not.** The dump is shared and read only. Rows, sequence values, roles, database settings, and row-security flags written in one database are invisible to every other database, including the one that took the dump and a database started after those writes. Tests on real PGlite cover the first, second, and third database for each of those, extensions (pgvector), and the row-security flags for each fixture variant. They also cover a third call that arrives during the second one's apply, a second call that fails while another waits, a changed catalog, `close()` of one database, 30 distinct catalogs in one process, a dropped key that is built again, and a database or a claim that holds a dump when it is dropped.

**Measured**, 22 tables, PGlite 0.6.1, Bun 1.4.4, end to end through `testing()`, medians with the range. The first and second calls are 10 cold processes of 12 calls, run in turn with the other trees. Calls 3 to 12 are from one process (n = 10) and pooled over the 10 processes (n = 100).

| | Before the PR | PR head (dump on the first call) | This decision |
| --- | --- | --- | --- |
| First call | 1,522 ms (1,425 to 1,584) | 1,608 ms (1,506 to 1,665) | 1,504 ms (1,364 to 1,635), −1.2% |
| Second call | 1,165 ms (1,055 to 1,250) | 219 ms (203 to 256) | 1,258 ms (1,140 to 1,388), +8.0% |
| Calls 3 to 12, n = 10 | 1,156 ms (1,126 to 1,221) | 190 ms (158 to 218) | 166 ms (157 to 204), 14% |
| Calls 3 to 12, n = 100 | 1,152 ms (1,023 to 1,324) | 179 ms (150 to 235) | 176 ms (144 to 246), 15% |
| Memory per additional open database, 16 held, 3 runs | 217.0 to 222.3 MB | 204.3, 206.8, 208.9 MB | 207.3, 207.7, 208.7 MB |
| Dumps kept for 30 catalogs, each claimed once | none | 30 (1,163 MB) | 0 |
| Dumps kept for 30 catalogs, each claimed three times | none | 30 (1,163 MB) | 3 (125 MB) |

The second call costs +8.0% over today because it takes the dump (`CHECKPOINT` and the tar), and it is the price of finding out that a key repeats. A catalog claimed once pays nothing extra. The 30-catalog rows count the dumps the code holds, not resident memory. Resident memory did not separate the trees in this container: after the 30 catalogs it was 754 MB (PR head, once each), 766 MB (this decision, once each), 466 MB and 454 MB (three each), and 768 MB for the code before the PR (three each). A booted PGlite alone showed about 720 MB resident here, and 30 retained `Blob`s from `dumpDataDir` added nothing to resident memory, while 10 copies written into `Uint8Array`s added about 37 MB each. The cause was not found, so the retained size is stated as bytes held and not as RSS.

Memory is released on `close()`: after 16 databases are closed, resident memory falls from about 3.5 GB to 244 to 293 MB, against 239 to 241 MB before the PR. The tarball is 1,697,277 bytes before the PR, 1,706,582 at the PR head, and 1,708,214 here (`npm pack --dry-run --json` after `bun run build`). The PGlite connect entry is 19,043 minified bytes before the PR, 19,836 at the PR head, and 20,103 here, because `prepareTemplate` is in `open()` and the store carries the retention rule. The feature-less app graph and the single-file connect bundle are byte for byte the same. Cold import medians (n = 10) of `okmodel/testing` are 7.3 ms before and 7.7 ms after, and of `okmodel/pg/pglite` 4.2 and 4.1 ms. The samples are small and from one machine, so they indicate size and not a bound.

**Limits.** The second call is slower than before by the cost of the dump. A catalog that is claimed exactly twice pays for a dump nobody uses. A project that cycles through more than three repeating catalogs drops a dump before it is reused, and each of those catalogs then applies the catalog and takes a dump on every pass through. The set of seen keys grows with the number of distinct catalogs, one string each.

No public type, error code, or error kind changes. No catalog hash change. Nothing is breaking.
