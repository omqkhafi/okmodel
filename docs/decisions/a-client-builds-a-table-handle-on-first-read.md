# a-client-builds-a-table-handle-on-first-read — A client builds a table handle on first read

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`openClient` built a handle for every table in the schema, on the root client and again for every `use()`, `for()`, `unscoped()`, `with()`, `tx()`, and nested `tx()`. A request that derives a client and reads two tables paid for all of them, and a guard multiplies the price because it wraps every method of every handle. A client, root or derived, now builds a handle the first time that table is read and keeps it for the client's life. Nothing is shared between clients: a handle closes over its session. Public API, types, and error codes do not change.

**The client stays a plain object.** Each table name is defined as an enumerable, configurable accessor, and the first read replaces it with the handle as an ordinary data property. `Object.keys`, `in`, a spread, destructuring, assignment, and `delete` behave as they did. What can tell the difference is code that looks at a property without reading it: `Object.getOwnPropertyDescriptor` returns an accessor for a table not read yet, and `console.log(db)` prints it as a getter. The `tables` map that `table(name)` and the client hooks read is internal, and is a `Proxy` that builds on `get` and remembers a `delete`, so it costs the same at 5 and at 200 tables. Tenancy still hides a name by deleting it, and a view still reads its own handle and deletes the name, so a view's handle is the one kind that is built when the client is opened.

**What a hook does to the session is client-level work.** `rlsTenancy()` and `sessionSettings()` wrapped `session.pool` from their table-level call, which ran at open only because every handle was built at open. Left there, a `for()` or `with()` client would have had an unwrapped pool until its first table read, and a `tx()` opened before that would have run without the tenant or the settings. Both now do it in the client-level call, which receives `session`. A table-level hook may only touch the handle it is given. `rlsTenancy()` also loses the two variables that carried the `~rls` check from the table call to the client call.

**Rejected.** A `Proxy` as the client makes a derive constant time (about 0.06 µs against about 1 µs for 30 names in a microbenchmark), but every read of a table stays a trap (12 ns against a property load), `ownKeys`, `has`, and the descriptors have to be reimplemented and kept true under assignment and delete, and the client stops being a plain object to anything that inspects it. Accessor descriptors shared per schema, with the session read through `this`, were not faster than one closure per name and break when `this` is a wrapping `Proxy`, which the topology client is.

**Cost.** A derive still defines one property per name, about 40 to 50 ns a table. `packages/bench/src/derive-cost.ts`, no query, Bun 1.4.5 on an Apple silicon laptop, three interleaved runs of each side, microseconds per derive, median: 30 tables `use()` 2.87 to 1.27, `for()` 4.03 to 1.35, `use(guarded(fn))` 39.8 to 1.72; 200 tables `use()` 26.1 to 9.4, `for()` 35.1 to 9.7, `use(guarded(fn))` 281 to 10.4. With 5 tables and one read, `use()` goes 0.52 to 0.61, since the read now pays for the build, and `for()` is flat.
