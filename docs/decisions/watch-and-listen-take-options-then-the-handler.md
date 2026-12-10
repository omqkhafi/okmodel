# watch-and-listen-take-options-then-the-handler — Watch and listen take options, then the handler

- **Status:** superseded by watch-argument-errors-throw-at-the-call
- **Area:** runtime
- **Supersedes:** none

---

Amends `decision:a-named-watch-hands-each-handler-the-row-as-it-is-now`, which left an object first argument as the live query. A table `watch` had two orders for the wake form, `watch(handler, options)` and `watch(options, handler)`, and told a live query from a wake by looking for find keys in the first object (`FIND_KEYS`). Both break the charter: one way, and a mode chosen by type, never by guessing.

**One order.** The handler is last. Options come before it. The type of the first argument is the mode: a function is a wake, a string is a named subscription, an object is options. In the options object the key `query` present is a live query, and its value is what `find` takes. Absent, it is a wake. No other key decides the mode.

```ts
db.orders.watch(() => refresh());
db.orders.watch({ every: "30s" }, () => refresh());
db.orders.watch({ query: { where: { status: "open" } }, every: "30s" }, (rows) => render(rows));
db.products.watch("search", { where: { active: true }, from: From.snapshot }, { upsert, delete });
listen(db, "jobs", () => poll());
listen(db, "jobs", { every: "30s" }, () => poll());
```

**The options are a closed set.** `every`, `throttle`, `signal`, `onError`, `push`, and `query`. Any other key is OKM1120 with the accepted set and a did-you-mean when a name is close. A key that is far from every accepted name, such as `where`, gets one more sentence: find options go under `query`. The refusal reads the key only to word the fix. The mode never depends on it. `listen` takes the same set without `query`.

**What is removed, each OKM1120 with a fix that shows the new call.** `watch(handler, options)`. `watch(query, handler)`, whose find keys at the top level are an unknown option. `watch(query, options, handler)`. `watch({ query })` with no handler, and `watch(options)` with none. `listen(db, channel, handler, options)`. Like every parse error of a watch, they surface on `run()`, because the subscription is opened in a microtask.

**Deleted.** `FIND_KEYS`, `isQuery`, the three-argument query-first overload, and the handler-first overload. The table `watch` goes from nine overloads to seven. `listen` goes from one signature with an optional options to two overloads, handler alone and options then handler.

**Typing.** The live handler's rows are `ResultRow` of the `query` literal, read through the same `ReadSeal` and `FindKey` seals `find` uses, so `select` narrows the row and an unknown key or field is a type error. A dotted `select`, an object `select`, and `computed` are not typed here, as before: the live read was `ResultRow` of the whole `FindOptions`, so nothing that typed before stops typing.

**`until` is not changed.** `until(query, { timeout })` keeps the query first and the options second. It is a single call that returns a promise, not a subscription, and its second argument is not a handler. It sits beside the live form with find keys at the top level and `query` as a first argument, where the live watch has them under `query`. Whether it follows is a separate decision.

**Cost.** The parser got smaller: one path for the table, one for a channel, no key list. The featureless startup graph does not change.
