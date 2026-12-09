# a-named-watch-hands-each-handler-the-row-as-it-is-now — A named watch hands each handler the row as it is now

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

Amends D374 and `decision:the-change-feed-and-close-tell-the-truth`. The table `watch()` made a consumer collect keys, read their rows, and work out deletes by hand. A string first argument is now a named subscription, the name is the cursor per table, and the last argument is the handler: an object of per-row handlers, or a function. An object first argument is still the live query. The old `{ feed: "..." }` first argument is OKM1120 with a fix that says to pass the name first.

**The row is read, not copied.** The feed stores keys, so a batch is turned into rows by the typed `find`, 200 keys to a read, an OR chain over the key columns (5 ms for 200 keys and 40 ms for 1000 on one PostgreSQL 17). A key that comes back is a row as it is now. A key that does not is gone, by a set difference and never by `op === "delete"`, because a change can be older than the table. `where` is membership, so a row that leaves it is a `delete`, and on a scoped or RLS client `delete` means not visible to this client. A scoped client leaves the tenant key out of the key `where`, because the scope sets it.

**Classification and order.** Per key: gone is `delete`; found is `insert` when the batch holds an insert for it after the last truncate, else `update`; `upsert` takes both. An insert then a delete gives a `delete` and nothing else. A batch runs `truncate`, then `insert`, `update`, and `upsert`, then `delete`, and only the keys after the last truncate are read. Delivery is at least once: a handler that throws puts the whole batch back, the cursor having not moved.

**Only the keys present cost a read.** `ops` comes from the handler keys. A consumer with only `delete` reads the key columns of the keys it was told about and never a row, because "not found now" needs an existence check and a re-inserted key must not be reported as gone. With a `where`, `delete` also reads updates: that is how a row leaves the set.

**A truncate is never skipped without a word.** A truncate with no `truncate` handler and no `truncate: false` stops the subscription with OKM1120. The cursor stays, so the failure repeats until the code is fixed. No new code and no new kind: it is the same refusal as any handler shape the call cannot run.

**The function form.** `(changes, { read, tx })`. `changes` are the raw `{ op, key }` items filtered by `ops`, and the cursor moves over everything read. The trigger SQL is unchanged. `read()` is lazy and memoized for the same options, returns `{ rows, gone, truncated }`, and `read({ select })` overrides `select` for one call. With `transaction: true` the read goes through the handler's transaction.

**What is refused, and what is not built.** Every refusal is OKM1120 with a fix: the old `{ feed }` form, an option in the handler position, a string for `from`, an empty or unknown `ops`, an empty handler object, an unknown handler key, and `upsert` with `insert` or `update`. `concurrency`, `batch`, `watch().pull()`, `ignoreSelf`, a payload on `listen` or `tx.notify`, row images, and a column filter are not built. A key stays `Record<string, unknown>`; a typed key is after 0.12.

**Why no payload on `listen`.** A notification is capped at 8000 bytes, is lost when no one listens, collapses into one, and commits with no cursor. A consumer that must see every row reads the feed.

**Cost.** All of it loads with the watch chunk: the parser is in `watch.ts`, and the reads, the classification, and the scan load with the first named subscription. The featureless startup graph does not change. A named call costs about 2000 type instantiations (six calls: 146,744 to 158,816).
