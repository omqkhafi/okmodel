# route-shapes-read-keys-from-path-params — Route shapes read keys from path params

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

`validators(app).<table>` gains `key(...)`, `updateBy(...)`, `insertIn(map)`, and `scope(map)`. Nothing existing changes. A route such as `PATCH /tasks/:id` has the id in the path and the fields in the body, and the engine merges both into one input. `update` refuses that input, because `id` is not an update field.

**Names and forms.** A string is a column name and is also the param name. An object maps a param name to a column: `{ taskId: "id" }`. No argument means the primary key, for `key` and `updateBy` only. Input is read by param name, and the parsed output always uses column names. A param name that is another column of the table is refused, so a key in the input is never both.

**What a mapping must be.** `key` and `updateBy` need one whole unique key among the mapped columns: the primary key, a unique constraint, or a unique index, single or composite. The tenant key is left out of every key, since the scope sets it. Every other mapped column must be a foreign key, a column with `references()` or one a `foreignKeys` entry names. `insertIn` and `scope` map foreign keys only. A mapping that fails throws when the shape is written. A column that is not part of a unique key is OKM1104, the code of a conflict target that is not unique. A column that is not a foreign key, not a column, or a call that is malformed is OKM1120. No new code. The model keeps relations and not keys, so the foreign keys and the unique indexes with no predicate are read from the declared table, when a shape is built and not before.

**Partial unique indexes.** A unique index counts when it has no predicate, or when its predicate is exactly the archive filter `archivable()` writes, read from `table.model.archive` and printed the way `archive-bind.ts` prints it, since reads, updates, and deletes add that filter. Any other partial unique index does not prove one row, so it is OKM1104 and the message names its predicate.

**Coercion.** A path value is text. The shape reads it with the engine's own column kinds, wire check, and derived checks (`pathReader`), so a bad uuid is `uuid`, text for a number is `type`, and a number out of range is `integer_range`. Digit text becomes a number for `integer`, `smallint`, and a `bigint` that reads as a number, and a `bigint` for one that reads as a bigint. A value that is not text is `type`. The brief called the uuid issue `invalid_type`. No issue has that key, and `uuid` is what a body gets, so the path gets the same.

**Output.** `key` and `scope` return the mapped columns. `updateBy` returns them and then the update fields. `insertIn` returns them and then the insert fields. The update and insert checks run with the mapped columns left out, so a body cannot set one: a body value for a mapped column is `path_key`, and the path value is the one returned. Every mapped column of `updateBy` is meant for `where`, and `set` is the rest.

**Metadata for contracts.** Each shape has a frozen `path`, a list of frozen `{ param, column }` in the order the call named them. OKEngine's contracts extractor reads it. The JSON Schema marks each path property with `x-okmodel: { in: "path", param, column }`. The input schema names the fields by param and types them as text, and the output schema names them by column, as the column holds them.

**Cost.** A shape is built when it is called. A table that never calls one does not read its keys or its indexes. A shape is a Standard Schema with `validate`, `check`, `jsonSchema`, and `~standard`. It has no `pick`, `omit`, or `strip`.

**Types.** A column name is a key of the table's row, so a wrong name is a type error. A map's values give the output keys and types. `key()` and `updateBy()` with no argument type the key as `id` when the row has one and as loose keys otherwise, since the primary key is not in the table type. Name the columns to type any other key.
