# one-spelling-per-runtime-and-client-idea — One spelling per runtime and client idea

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** describe-hashes-and-json-schema-for-filters, validators-on-the-schema-value-with-json-schema, testing-keeps-a-named-pool-and-okm2132-follows-scope

---

OKModel is unreleased, so a runtime or client shape that fails the API charter is reshaped now. Each idea has one spelling. D310, D311, and D326 are superseded where they describe a second form. `connect-and-client-features-are-values` still types `onRoute` on a topology; `replicaState` stays a runtime seam and leaves the stable types.

`describe(schema)` takes a `schema()` result. `{ catalog }`, an earlier description, and an object that carries `catalogHash` and `startupHash` are OKM1120. The fix says to pass the schema value and to load stored JSON with `buildCatalog`. The hashes are always recomputed. `{ minPostgres }` on the call raises the floor.

`testing(open(), { schema, seed })` takes the driver first and the schema in the options. A schema in the first argument, and `driver` in the options, are OKM1120. `seed` and `migrate` stay.

`aggregate` takes `count: true` and `select: { name: { sum: "field" } }` (and `avg`, `min`, `max`, and `count: true` on an entry). The list form is OKM1120. A distinct count inside `select` is `{ count: "field", distinct: true }`: the same word as `distinct` on `find` and `count`, and a flag on that one count. `distinct: false` counts the field. `distinct` on `sum`, `avg`, `min`, `max`, or on `count: true` is OKM1120, and so is a field list. `countDistinct` is OKM1120, and the fix names `{ count: "field", distinct: true }`. `having` and `orderBy` name `count` and the select names. `distinct` on `find` and `count` is `true` or a list of fields. `distinctOn` is OKM1120, and the fix names `distinct`.

`db.route("primary" | "replica")` replaces `db.using`. `db.use(feature)` stays. `find({ route })` stays. `using()` is OKM1120.

`connect({ observe })` replaces `hookm`. The write callbacks are `onCommit`, `onRollback`, and `onUnknown`. The old names are OKM1120, and the fix names the new one.

`decision:one-spelling-per-runtime-and-client-idea`
