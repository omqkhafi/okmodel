# the-change-feed-and-close-tell-the-truth — The change feed and `close()` tell the truth

- **Status:** accepted
- **Area:** runtime, dialects
- **Supersedes:** none

---

Amends D374. The feed and `close()` each said something the code did not do. Nine changes make them say what happens.

**A key that left is a `delete`.** An `UPDATE` that changes a primary key, moves a row to another partition, or shifts keys fires no insert or delete trigger, so the old key was never reported and a consumer kept its row. The update branch now also writes a `delete` row for each key in `okm_old` that is absent from `okm_new`. The test is an anti-join on the raw key columns with `=`, not a jsonb `except`: a key another row of the same statement took stays, and the planner can hash it. The cost is one more statement in the trigger, and it writes no row when no key left. On a 500k-row single-statement `UPDATE` that touches no key, the trigger takes 5.8% to 7.7% longer than before (medians of two runs of 15 interleaved rounds, one machine with two replicas streaming). A first run of 7 rounds read 16.4% with the old trigger's rounds spread from 2117 to 2527 ms and the new one's from 2322 to 2996 ms; the larger runs are the figure, and the first is recorded because it was over the 12% line.

**A `timestamptz` key is UTC.** `jsonb_build_object` prints a `timestamptz` in the writer's `TimeZone`, so one row had one key per session setting. A key whose column type is `timestamptz` is now taken `at time zone 'UTC'`, which the feed text prints as `2024-03-10T12:00:00.5`, or `infinity`. The key types that still print with a session setting are `money` (`lc_monetary`), `bytea` (`bytea_output`), `interval` (`IntervalStyle`), and `real` and `double precision` (`extra_float_digits`). A cheap fix for each would change the layout or the cost of a feed row for a type few tables key on, so they are listed in the handbook as limits and are not refused. A key whose equality is looser than its text (a `numeric` whose scale changes, a `citext` whose case changes) is not seen as a key that left: the anti-join uses the column's own `=`, which is the same as the primary key's.

**A `bigint` or `numeric` key keeps every digit.** `JSON.parse` turns a number above 2^53 into a rounded double. The read selects `key ->> field` as text beside the jsonb and decodes it with the column's `decode`, so a key arrives the way `find` returns that column: a decimal string by default, a `bigint` or a number when the column says `as`. The feed table is unchanged.

**`transaction: true` says what the handler gets.** `handler.length >= 2` made a wrapper, a default parameter, or a bound function change what a handler received. `transaction: true` opens the transaction and passes `{ tx }`, and without it the handler takes only `changes` and the library never reads the handler's length. The handler's type has two overloads, so `tx` is on the context only when the option is.

**`close()` stops every listener it was asked about.** A table `watch()` and a `connect(pool, { listenUrl })` listener were not in the registry `listen()` used, so `close()` left them running and a late wake-up ran a handler on a closed client. All three register in `session.closing.held`. `close()` stops them, waits for a handler that is running, and then closes the pool only when the client opened it. After it, `watch`, `listen`, and `until` are OKM1805. The server drops a listen backend a few milliseconds after the client closes its socket, which the tests allow for. A scoped client shares its parent's registry and its own `close()` does nothing, as before.

**A cursor behind retention stops the subscription.** Retrying cannot catch up, so a throw on every pass was a loop that said nothing new. Without `onResync` the subscription stops, `run()` rejects with OKM1935, `onError` hears it once, and `state` is `"stopped"`. `onResync: "restart"` continues from the floor with no rebuild. The function form is kept and unchanged.

**A listen connection that hears nothing is a pooler.** A transaction pooler opens `LISTEN` and delivers nothing, and it resets the connection with `DISCARD ALL`, which drops the session advisory lock the consumer holds. The hub's self-test now marks a result that received nothing as silent, and `transaction: true` on such a hub is OKM1936, as it was on a URL that names a pooler. A standby that refuses `LISTEN` is not silent and not refused. A table with `push: false` has no self-test, so only its URL is read.

**Unknown keys are OKM1120.** `watch({ feed })` and the subscription options ignored a misspelled key and ran with the default. They now refuse it with OKM1120, which names the key and the accepted keys. `table()`-level refusals are unchanged.

No new `ErrorKind`, no change to the catalog hash, and no change to the feed table beyond the three key rules above. OKM1935 and OKM1936 keep their codes and get new summaries and fixes.

**Budgets.** The runtime entry and the featureless application startup graph do not grow, in minified or gzip bytes: the registry change replaced a branch in `listen` and the closed-client check is loaded on first use. `okmodel/pg/watch` grows by 694 minified and 287 gzip bytes, inside 800 and 300. The type cost of the public surface is unchanged: the same instantiations in every row of `type-cost`.
