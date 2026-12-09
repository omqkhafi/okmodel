# watch-argument-errors-throw-at-the-call — Watch argument errors throw at the call

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** watch-and-listen-take-options-then-the-handler

---

The order from `decision:watch-and-listen-take-options-then-the-handler` stands. The handler is last. Options come before it. The type of the first argument is the mode: a function is a wake, a string is a named subscription, an object is options. `query` in that object is a live query. `listen` takes the same options without `query`. A removed form is OKM1120 with a fix that shows the new call.

What changes is when a bad call is reported. The subscription used to open in a microtask, so a bad argument rejected `run()` and a caller that never awaited `run()` saw nothing. `start` now runs in the call. A bad argument, a removed form, a named watch on a table with no feed, and a live query with no limit throw at the call. A table that declares `watch()` and no `feed` still offers the named type. The call refuses it with OKM1121. A live query with no `limit` and no `limits.find` is OKM1101. A failure while the subscription is running still goes to `onError`. OKM1101 and OKM1121 that still arise there end the subscription, so `run()` rejects.
