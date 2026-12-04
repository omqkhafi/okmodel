# validator-names-and-output-columns — Validator names and output columns

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

This adds to `decision:validators-on-the-schema-value-with-json-schema`. `pick` and `omit` on a validator, on `app.output`, and on the client handle check each name against the table's columns when they are called. A name that is not a column is OKM1120 with the accepted names and the nearest column, so a typo fails where it is written and not as a silent no-op. `pick`, `omit`, and `strip` on `update` keep reading a `{ set }` body as its `set`, as `update.validate` does.

The output schema leaves out a hidden column, including one hidden with `filterable`, and a sensitive column, because a boundary that documents a read must not name what a read does not show. A column whose `hidden` flag is not set stays in. `validate` on `app.output` still returns its value unchanged.

A `v.min` whose bound is not a number is not dropped from the JSON Schema: it is listed under `x-okmodel.unchecked` with its field and key, like every other rule the schema cannot state. The checks on the Standard Schema call read the value as sent, before `trim` and `lowercase`, and the Validation page shows `trim` before `email` to make that visible.
