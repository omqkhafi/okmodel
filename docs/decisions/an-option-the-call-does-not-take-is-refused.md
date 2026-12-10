# an-option-the-call-does-not-take-is-refused — An option the call does not take is refused

- **Status:** superseded by connect-closes-its-keys-per-driver
- **Area:** product
- **Supersedes:** none

---

Every option an app can write is accepted, a type error, or a coded refusal. None is dropped without a word. A key or value that a call does not take raises OKM1120, retitled "Option not accepted". Its message is one standalone sentence that names the key, and `fix.summary` lists the accepted set and the nearest name. The closed sets are `connect()` per driver, the `watch` and `partition` values of `table()`, `schema({ codecs })`, `listen()` and `named()` options, the column-builder option objects, `.validate()` rules, and the top level and nested keys of the CLI config. `schema()` and `table()` keep OKM1060 for a key they do not know. `watch()` and `partition()` do not check their own keys: the table that takes the value refuses it.

Unknown keys that `connect()` does not own stay with the driver. A typo in a driver option is not caught, on purpose, because the driver's option set is the driver's to define.

## Retired

- OKM1948, OKM1949, OKM1950, and OKM1204 and their stubs. Their conditions are now OKM1120 or OKM1060, or the member is gone and the call is a native `TypeError` (`t.composite`, `t.range`, `db.guarded`, `db.watch`, `db.safe`).
- OKM1051 and OKM1191 are deleted. OKM1110 folds into OKM1812. OKM1604 merges into OKM1601.
- The regex acceptance behind OKM1861 and OKM1868 to OKM1879 is removed. Capability refusals are always OKM1860, and `FeatureEntry.code` is gone.
- `validation` and `style` leave the known keys of `schema()` and `table()`.

Earlier decisions that name a retired code as thrown (`listen-is-a-function-over-the-client`, `watch-and-partition-are-values-the-core-never-imports`, `watch-values-are-validated-and-deduped`, `connect-and-client-features-are-values`, `composite-and-range-are-values-the-core-never-imports`, `validation-is-declared-on-the-field-boundary-is-validators`, `testing-keeps-a-named-pool-and-okm2132-follows-scope`) are not edited. Where they differ, this record decides.

## Wording and defaults

- OKM1111 also covers a positive `timeout` on a driver that cannot cancel, and the neon `searchPath`.
- A coded error thrown without its own fix takes the fix of its registry entry. A generic "Change the value so it passes the check." no longer ships from a coded throw, and `thrown()` in the example pairs rejects it.
- A raw `TypeError` on `session`, `namespace: 5`, `connect()` with no arguments, and `traits` is now a coded OKM1120.
- The wording of OKM1111, 1061, 1060, 1126, 1602, 1130, 1812, 1921, 1102, and 1121 is revised so each names what was written.

## Checks

`tests/option-matrix.test.ts` replays the written forms against the closed sets. `okm check` on a valid config and the plan goldens do not change. A removed function or an unknown config key fails the run with the code, not silently.

## Cost

Measured with `bun run size` against the merge base. `okmodel/pg` is +2.3 KB min and +0.87 KB gzip. The startup graph of an app is +1.1 KB min and +0.63 KB gzip per driver. `okmodel/testing` is -0.4 KB min. `dist` is -4.3 KB. The runtime entry list and the featureless load lists change only by the new shared files. The size gate has no byte limit on these entries, so this is reported and not stopped on.

## Breaking

- An option that was accepted and ignored now raises OKM1120, or OKM1060 on `schema()` and `table()`.
- The retired codes no longer appear. A caller that matched on one matches OKM1120, OKM1060, OKM1812, OKM1601, or OKM1860.
- A removed function is a native `TypeError`.
