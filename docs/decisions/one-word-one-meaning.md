# one-word-one-meaning — One word, one meaning

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Each public option name means one thing, and every duration uses one grammar. The catalog JSON keeps the field names it already had (`every`, `from`, `at`, `count`, `keepFor`, `keepThen`, series `at`, `by`, `reset.from`), so a rename of an authoring key does not change a catalog hash or a plan for an existing database. The compiler and `okm pull` map the public names onto those fields. An old key is OKM1120 and the fix names the new one. Cited as `decision:one-word-one-meaning`.

**Watch and listen.** The poll floor is `maxLag`. The handler runs at least once per `maxLag` even when no notification arrives. It pairs with `throttle`. `every` stays the relation operator `every(where)`.

**`until`.** One object, the same order as `watch`: `until({ query, timeout, signal? })`. `timeout` is required. The two-argument form is OKM1120 and the fix shows the object. This replaces the two-argument `until` left by `decision:watch-and-listen-take-options-then-the-handler`. The rest of that decision, options then the handler, still stands.

**Partition.** `every` is `width`, `at` is `timeZone`, the rule start `from` is `origin`, hash `count` is `modulus`, and the retention object `keep` is `retain`. Explicit child bounds keep `from` and `to`, which mirror SQL `FROM ... TO`. `retain.for` is a calendar span such as `"13 months"`, not a `Duration`. The watch feed's `keep` stays.

**Sequence.** The time zone `at` is `timeZone`, and `bucket`'s `tz` is `timeZone` too. The reset date column `by` is `resetBy`. `by` stays the partition method. The reset anchor `from` is `origin`. The series-reset `every` is a count of `unit`, a different kind from the poll floor and the partition width, and it stays. A later name, if one is wanted, is `span`.

**Other words.** `table({ reference })` is `requiredRows`. `.references()` stays the foreign key. `stream({ batch })` is `stream({ size })`. `db.batch()` stays. A Postgres schema on `fn`, `view`, `materializedView`, and `extension` is `namespace`. The CLI flag is `--namespace` (`decision:one-target-shape-one-cli-vocabulary`).

**Durations.** A `Duration` is a number of milliseconds, or digits and `ms`, `s`, `m`, `h`, or `d`. No fraction, sign, or space. One parser, `parseDuration` in `src/contracts/option.ts`, which the featureless graph already loads. It is what `maxLag`, `throttle`, `until`'s `timeout`, `CallOptions.timeout`, `feed.keep`, `probe`, `idleTimeout`, `timeouts.*`, and the migrate options accept. The `Ms` suffix goes away on those public options: `pause`, `statementTimeout`, `lockTimeout`, `idleTimeout`. `routing.maxLag` is a duration or a byte size. A bare number stays refused there, because a number would not say which. `connect({ timeout, signal })` keeps the name `timeout` and bounds only the startup check. A later call uses `CallOptions.timeout` or `timeouts.statement`.
