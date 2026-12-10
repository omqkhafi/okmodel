# every-option-object-refuses-what-it-does-not-take — Every option object refuses what it does not take

- **Status:** accepted
- **Area:** product
- **Supersedes:** none

---

Every option object an app or a config file can write is closed. A key it does not take, and a value an option does not take, is OKM1120, in one sentence shape: the call, the key, the accepted set, and a did-you-mean when a name is within edit distance 2. The one place for the text is `src/contracts/option.ts` (`closedKeys`, `refuseOption`, `refuseValue`, `invalidOption`). No call writes its own copy.

## Rules

- **One refusal, one code.** An unknown key is OKM1120 everywhere. `table()`, `schema()`, `storage`, `trait()`, `timestamps`, `archivable`, and a `watch()` table setup no longer use OKM1060. `warnings`, `writeObserver`, `limit`, `offset`, and `expect` no longer throw the literal code `"invalid"`. `tx({ retry, timeout })` and `batch` keys no longer use OKM1121. OKM1060 stays for wrong content of a definition: a bad length, an empty picklist, a casing other than snake or camel. OKM1121 stays for a value of the wrong shape: a plain object where a scalar goes, an empty `or()` branch, a `retry` that is not a whole number.
- **Every object is closed.** This step closes the objects that still took any key: the `table()` sub-objects (`requiredRows`, `foreignKeys` and its `references`, `primaryKey`, policy entries, exclusions), `index().with` per access method and `index().using`, the event presets, the write option objects and `onConflict`, `archive` and `restore`, `sync`, `tx`, `batch`, `notify`, `advisoryLock`, `procedure.run`, the observers, `otel`, `toOtel`, `warnings`, `filters`, `bucket`, window functions, `matches`, `relevance`, `headline`, the `orderBy` item, `testing()`, the migrate call options, every fleet option, and every CLI config object. A boolean option takes `true` or `false`. An enum option names its accepted values.
- **A fix that helps.** An OKM1120 throw site passes a `fix` that says what to pass, never "Pass the value the message says this call takes." or "Change the value so it passes the check." `fail("OKM1120", message, fix)` in the read planner takes the fix by type. `scripts/refusal-fix.ts` and `tests/package.refusal-fix.test.ts` fail on any OKM1120 throw site without one.
- **A preset cannot shadow a member of its table.** `connect` builds the handle of each table that has presets and refuses a preset whose name is already a member of that handle with OKM1040. A watch table has `until`, a sortable table has `move`, an archivable table has `archive`. A name that is free on that table stays allowed. The static reserved list keeps only the names no handle has (`then`, `lock`, `subscribe`, `stream`, `inspect`, `explain`, `with`, `for`, `as`). A trait refuses those at `trait()`. A name that is a client method is refused at `connect`.
- **The CLI config is closed.** A fleet target, a fleet group, a role entry, a `memberOf` entry, and every other nested object refuse an unknown key. A custom role key within edit distance 2 of a reserved key is refused, and the fix names the reserved key. `grants` is typed. `okm check` refuses a `timeouts.lock` below 0, a `namespace` that is not an identifier, and a `fleet.parallel` below 1.

## Retired

OKM1061 has no throw site left. A table or trait option that the types accepted and this version did not implement is an option the call does not take, so it is OKM1120. The code and its page are removed. A `computed` key on a table is OKM1120, and its fix names `schema({ computed })`.

Earlier decisions that name OKM1060, OKM1061, OKM1121, or the code `"invalid"` for an unknown key (`connect-closes-its-keys-per-driver`, `an-option-the-call-does-not-take-is-refused`, `table-storage-unlogged-fillfactor-autovacuum`, D130, D132, and the records that cite them) are not edited. Where they differ, this record decides. `connect-closes-its-keys-per-driver` said that "the follow-up that makes every unknown key OKM1120 is a separate change". This is that change.

## Cost

The featureless startup graph (`scripts/app-startup.ts`) is measured with `bun run size` against the main the branch started from. The read planner and `schema()` are on that graph, so the fix text they carry counts. Option-key lists for an object that exists only when a feature is used stay in that feature's module.

## Breaking

- An unknown key that was OKM1060, OKM1121, or `"invalid"` is OKM1120.
- An unknown key that was silently ignored is OKM1120: a role key, a fleet target key, a `foreignKeys` entry key, a `.with()` key, a second `notify` argument, a `queryObserver` key, a `filters()` key, a window frame key, an `orderBy` item key, a `headline` key, `testing()` options.
- `archive` and `restore` take `signal` and `timeout` only. `.expect(n)` is the way to state an expected count, so `expect` as an option is refused.
- A preset named like a member of its own table (`until` on a watch table, `move` on a sortable table, `find` anywhere) is OKM1040 at `connect`. A trait preset named `find` or `update` is refused at `connect`, not at `trait()`.
- A `namespace` that is not an unquoted identifier is refused by `okm check`.
- OKM1061 is retired.
