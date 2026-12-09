# one-spelling-per-idea-and-no-silent-form — One spelling per idea, and no silent form

- **Status:** accepted
- **Area:** product
- **Supersedes:** none

---

OKModel is unreleased, so a shape that fails the charter is reshaped now. Each runtime idea has one spelling, and a call either does what it says or refuses with OKM1120 and a fix. No new error code.

One way: one order, one spelling, options before the handler or function. Identity first: a named thing takes its name as the first positional argument. Mode by type, never by key sniffing or arity. A ladder, not a fork: no new verb where an option covers it. Safe default, loud exception. An unknown or unsupported key, value, or form is OKM1120 with the accepted set and a fix. A renamed or removed form is refused with a fix that names the new one. No migration docs.

A closed value set with meaning is a plain frozen constant with a doc comment per member, in the module that owns the feature (precedent: `From` in `src/runtime/watch-from.ts`). Self-explanatory words (`asc`, `cascade`) stay strings. Never both forms for one option.

`returning` on every write is `true`, `false`, or a field list. The error names `returning`. Method defaults stay: `insert` returns the row, `update` and `delete` return `{ count }`.

`expect` is the chain method `.expect(n)`. The option form is refused. `orderBy` takes `dir`. `watch(true)` is refused. `prepared` is `named()` or absent; `"unnamed"` and `false` are refused.

`DriverCapabilities` has no named-statement flag. postgres.js, node-postgres, Neon (not on a transaction-mode pooler), and Bun.sql honor `prepared: named()`. PGlite's option list omits `prepared`, so `named()` is OKM1120.

A named watch holds one connection for its lease and reads on another. A pool whose `stats().size` is below 2, including PGlite and postgres.js `max: 1`, is refused at the start. A transaction-pooler URL is not: that feed runs on the leased connection.

`flush(observer)` is gone. `observer.flush()` stays. `find().stream()` honors `offset`. `one` and `exists` refuse an undefined `where` key (OKM1129), as writes do. `find` and `count` still drop that key. `delete` has its own options. A list update does not take `id` and `where` together. `arr.append` and `arr.remove` take one element. `listen` does not take a transaction. `sync` runs two statements, and its relation argument is a to-many name.

`include: { all: "why" }` on a to-many relation is the documented escape for OKM1105. `find().all(reason)` is the same escape on `find`, and it stays.

Optional code stays lazy. The featureless startup graph does not grow for these refusals.
