# trait-indexes-meta-and-strict-handles — Trait indexes, meta, and strict handles

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`trait()` takes `indexes` and `meta` beside `fields`. `indexes` is a function of the table's column handles that returns `index()` calls. It compiles through the same `compileIndexes` as the table option, with `{ origin: "trait", name }` as provenance, so a trait index shows in plan, check, and pull like any index and follows the same naming and duplicate rules. `meta` is JSON that has to survive a round trip. It is exposed as `schemaTables(app).<table>.traits[name]` (`null` for a trait without it), and it is not in the catalog or its hash, so a library can keep weights or dimensions beside the columns without moving the schema. Reason: a library that adds columns to app tables had to declare the indexes on the table and keep its own settings elsewhere, so the trait that owns the columns could not own the rest.

A trait's `sealed` keys are omitted from the insert and update types, the same as a `guarded()` or generated column, so the call fails to type-check before the runtime refuses it with OKM1190. Reason: the write path already refused them, and the type said otherwise.

The column handles that `schema()` passes to a table's callbacks (`.generated()`, `indexes`, `checks`, `unique`, `foreignKeys`, a trait's `indexes`) refuse a field name the table does not have: OKM1060 with the handle name and the table. Reason: `sql` prints an `undefined` interpolation as `null`, so `sql\`upper(${c.nope})\`` reached the database as `upper(null)`, and a trait whose field names come from a spec turned a typo into `to_tsvector(null)`.

`schemaTables` adds `trait`, `generated`, and `insertable` to each field and `traits` to each table. `generated` is separate from `hasDefault`. Not part of this decision: a shadow-column concept, a raw-DDL hook, and acknowledging a generated-expression change automatically.
