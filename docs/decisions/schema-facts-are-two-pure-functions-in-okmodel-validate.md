# schema-facts-are-two-pure-functions-in-okmodel-validate — Schema facts are two pure functions in okmodel/validate

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`okmodel/validate` gains `schemaTables(app)` and `filtersJsonSchema(tables, table, spec)`. A tool that builds its manifest without running app code needs field and SQL names, column facts, the fields `search:` accepts, and the filters JSON Schema. It had `describe()` (compiles the catalog, 0.77 to 1.05 s per 1,000 tables), a throwaway `schema()` per field to learn casing, and the internal `.state`.

**Where it lives.** Two functions next to `validators`. Not a key on `BuiltSchema`: `BuiltSchema.tables` is the declared array that eleven call sites read and `describe()` refuses a non-array, so the new surface cannot take that key. Not a Proxy (three to seven times slower to read), not per-table getters, and not `describe()`.

**Shape.** `schemaTables(app)` is built whole on the first call, once per schema value, deep-frozen, and plain data that `JSON.stringify` writes. Each table has `sqlName`, `primaryKey`, `fields`, `relations` (relation name to related table key), and `search`. Each field has `sqlName`, `dataType`, `nullable`, `primaryKey`, `hasDefault`, `hidden`, `sensitive`, and `json`. `dataType` is the printed SQL type, so a vector column reads `vector(1536)` and there is no separate vector object. `field(sqlName)` is on the prototype and is not in the JSON. `namespace` is left out (it is always `public` when `schema()` runs), and so are trigram facts, `guarded`, the time modes of the write path, and issue keys.

**Four members beyond the list.** `filtersJsonSchema` has to give the same document from a facts file as from the app, and the base wrote it from the column kinds. A time column, a `bigint` or `numeric` that reads as a number, and an enum are not told apart by `dataType` alone, so a field carries `time` (the mode of a date or time column), `as` (`number` or `bigint`, only when it is not text), and `values` (the labels of an enum), each only where it applies. A column is a number on the wire because of `defaults`, which is state and not type.

**Effective state.** Facts are read from what `schema()` built: the model and the prepared columns it already keeps for the catalog. Not from the declared builders. A column a trait adds and a `defaults: { bigint, numeric }` are in the effective state and not in the declarations. This fixes three bugs with one cause: `validators(app)` ignored `defaults` for `bigint` and `numeric`; `describe().boundary.hasDefault` was false for a trait column; `filters()` accepted a hidden column a trait added, and every query then refused it. `validators(app).<table>.filters(spec)` calls `filtersJsonSchema(schemaTables(app), table, spec)`, so the two are equal by construction.

**Cost.** Nothing runs inside `schema()` or `connect()`, and a query never reads the facts. `schema()` keeps one more reference per table that declares a rule, the prepared columns. The first `schemaTables()` costs about an eighth to a fifth of `schema()` at 1,000 tables (`scripts/schema-tables-bench.ts` gates it at a quarter, and a spec at 150 microseconds). `bundle-purity` fails when `okmodel/pg` or a driver graph reaches the new module.

**Errors.** Unchanged: a hidden field is OKM1123, an operator `parse` cannot apply or a field that is also a page parameter is OKM1120, a target outside the three is OKM1203. A table the facts do not have is OKM1120 with the accepted names. A value `schema()` did not return is OKM1120.
