# one-way-to-settle-a-promise-is-the-safe-function — One way to settle a promise is the safe function

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A query had two ways to turn a rejection into `{ ok, value }` or `{ ok, error }`: the function `safe(promise)` from `okmodel`, and a `.safe()` method on every query and write handle. Ali decided on 2026-12-07 that there is one way, the function. The method goes. The function stays, and it never depended on the method: it is `promise.then` in `src/contracts/error.ts`, and the handle method was a one-line call into it.

**The shape.** `const result = await safe(db.notes.insert(body))`. A handle is a promise, so it is the argument. The result type is the one the method had.

**Removed.** `queryHandle` in `src/runtime/client.ts` no longer builds `safe`. `Query`, `Write`, and `SyncHandle` in `src/runtime/types.ts` no longer type it, so the call is also a compile error. The handle of `find`, `one`, `count`, `exists`, `page`, an aggregate, an archive call, a write, and `sync` all come from `queryHandle`, so one edit removes it from all of them. A JS caller who still writes `.safe()` gets the ordinary "not a function" error. No stub, no refusal text, and no registry code: a removed form with no new home gets none.

**Audit.** The method was used on 12 lines in 6 files: the spec (3), the errors page (1), and the tests (7: `insert-rows-pg`, `pg-read`, `validate-declared`), plus one line in an accepted record. It was in no source file, in the README, in `skills/okmodel/SKILL.md`, in an example, or in `docs/guide.md`, which already used the function. One test (`raw-sql-paths`) pinned the handle's member list with the string `"safe"`; the list lost it. The spec, the errors page, and the tests use the function form. The errors page says in one sentence that there is one way. An accepted record that names `.safe()` is not edited.

**Cost.** None added. `safe` lives in `src/contracts/error.ts`, which every entry already loads, and `client.ts` no longer imports it. The featureless load lists on Node and Bun are identical (64 files each, 429,417 bytes), and no file joined or left any entry. The client chunk every entry shares is 57 bytes smaller (27,479 to 27,422), so each of the 11 entries that list it is 57 bytes smaller in `entries.txt`. The other entries do not load that chunk. The featureless app's startup graph is 107 bytes smaller minified (97,737 to 97,630) and 41 bytes smaller gzipped.

**Not changed.** The `safe` function and its export, `SafeResult`, `OkmError.from`, the error registry, `changelog.md`, and every generated file.

**Breaking.** `query.safe()` is removed from every query and write handle. Write `safe(query)` with `safe` imported from `okmodel`: `await db.notes.insert(body).safe()` becomes `await safe(db.notes.insert(body))`. A call to the old method is a compile error, and in JavaScript a TypeError.
