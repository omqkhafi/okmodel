# table-handles-build-on-first-read — Table handles build on first read

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`openClient` built a `tableApi` for every table in the schema each time it ran: for the root client, for every derived client (`use()`, tenancy `for()`, settings `with()`), and for each `tx()` and nested frame. A derive over N tables cost N handle builds and the request touched two of them.

**A handle is built when its table is first read, and kept for that client's life.** Each name is defined on the client, and on the `tables` object a schema hook receives, as an enumerable, configurable accessor. Both read one per-client memo, so `db.users`, `db.table("users")` and a hook's `ctx.tables.users` are the same object. The first read turns the accessor into a plain data property, so every later read is a lookup. A write does the same. A client is still a plain object: `Object.keys`, `in`, spread, destructuring and `delete` behave as they did. A `Proxy` was the other option. It would have made every access, including `table(name)`, go through a trap, and kept the client from being a plain object.

**A delete is still a delete.** A hook that does `delete ctx.tables[name]` and `delete target[name]` (the tenancy hooks for an unscoped client, the view hook after it publishes into `views`) removes the name from both, and `table(name)` refuses it as before, with OKM1701 or OKM1120. The view hook reads one handle from `ctx.tables`, which builds that one. No hook reads every handle.

**No cache is shared between clients.** A handle closes over its `session`, which differs on every derive.

**The client-level hook call now carries `session`.** Two hooks did their per-session work as a side effect of the first table-level call: the `rls` tenancy hook armed the pool for the scope, and the `sessionSettings` hook wrapped it for `with()` settings or refused it for a required setting that was not set. With lazy handles a client that never reads a table, and only calls `batch` or `tx`, would have run on an unwrapped pool. Both hooks now do it in the client-level call, which runs once per client, and return from a table-level call. The pool is wrapped at the same moment as before, before any handle exists. `SchemaHookCtx` already had the optional `session` field, so no type changes.

**Not changed.** `tableApi`'s signature, `Connected<S>`, the OKM1120 and OKM1701 errors and the moment they throw, `guard.wrapClient` (it wraps methods by name) and `guard.wrapTable` (it runs inside `tableApi`, so a late handle is wrapped), presets, the archive view, `uses`, `session.tx.extras`, and the `okm.listen` and `okm.procedure` slots.

**Cost.** A derive is a linear pass of two property definitions per table instead of a handle build per table. A table-level hook runs on a handle's first read, so a trait hook such as `archivable()` stops being paid on every derive.
