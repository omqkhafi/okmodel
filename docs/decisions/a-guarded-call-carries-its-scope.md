# a-guarded-call-carries-its-scope — A guarded call carries its scope

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

A call guard sees the scope of the client that makes the call. `decision:guarded-clients-refuse-a-call-before-a-statement-is-built` is unchanged: the guard still runs before a statement is built, a throw still reaches the caller unchanged, and no new error code or `ErrorKind` was added.

**One way.** `Call` gains one optional field, `scope`. No new verb, no second spelling, and no constant. The fields are data, not a closed set, so they are not a frozen constant of the `From` kind. Options stay in front of the handler: `db.use(guarded(fn))` is the only install.

**The object.** `scope` has three independent optional fields, all present when they apply. `tenant` is what `for()` was given: one key is `{ key: value }`, and composite tenancy is the composite value. An `integer` key is a number. A `bigint` key is the decimal string `for()` stores, which is also the type `for()` publishes. `unscoped` is the trimmed reason. `trusted` is the reason `trusted()` stored. A `trusted()` client over an `unscoped()` client has both. The object is frozen, and so is a composite tenant value. `scope` is absent on a root call that has none of the three. An empty object is not a stand-in.

**Type.** `tenant` is `unknown`. A guard is not tied to one schema, and a type parameter on `use()` would grow the type cost. `unscoped` and `trusted` are `string`. The fields are read-only. A guard that reads only `kind`, `method`, and `table` still typechecks.

**When it is read.** The scope is built when the guard runs, from the session the lane or the listen slot already holds. It is not passed through `wrapTable` or `wrapClient`, and it is not captured when `guarded()` is installed. `derived()` copies the same guard onto the child, so `for()`, `unscoped()`, `with()`, `use()`, and `tx()` after the install show the child's session. Typed raw adds `trusted` from the string it already holds. Class `raw(handle, Class, ...)` and `countOnly` have no trusted reason: `trusted()` wraps the client and does not reach the table handle. Both still carry the session's tenant or unscoped reason. The guard runs in the shared compile, before the statement is built.

**What carries it.** Table methods, including `watch` and `until`, carry tenant and unscoped. Client methods (`batch`, `notify`, `advisoryLock`, a procedure, and `listen`) do too. `listen` is reported as `watch` and has no table. Typed raw carries all three when they apply. Class raw and `countOnly` carry tenant and unscoped and never `trusted`. `explain` is not a call. `tx`, `for`, `unscoped`, `with`, `use`, and `table` are not calls. The client they return carries its own scope on the calls inside it.

**Visible.** `tenant` is the caller's own value, not a secret. A guard that logs `call.scope` logs it.

**Cost.** The builder lives with `guarded()`, which an app loads only by importing it, and with typed raw, which loads on the first typed raw call. Class raw and `countOnly` share one compile, and that compile imports the builder only when a guard is set. The lane shares a chunk with `schema()`, so a static import there would put the file on the featureless graph. The featureless startup graph does not gain a file. The stubbed featureless bundle stays at the baseline. The cap was +30 minified and +10 gzip. The target is 0.
