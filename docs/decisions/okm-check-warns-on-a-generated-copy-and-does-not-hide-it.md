# okm-check-warns-on-a-generated-copy-and-does-not-hide-it — okm check warns on a generated copy and does not hide it

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

A generated column that reads a `.hidden()` or `.sensitive()` column holds the same words as an ordinary column. Reads return it, and logs and errors do not redact it. `okm check` reports it as OKM2137, `generated-shows-hidden`, level `warn`. The column is silent when it is `.hidden()`, or, for a source that is only sensitive, when it is `.sensitive()`.

**Warn, do not hide.** A generated `tsvector` is hidden by default because its words can be read back and nobody wants the vector on a row. Other generated columns are often a deliberate part of the source, such as the last four digits of a card, a year from a date, or a hash. The expression alone does not say which. Hiding the column would change the row type of a schema that works, and the author would have to learn why a field vanished. Copying `.sensitive()` would redact a part that was meant to be logged. So the author decides: add the mark, or ignore the finding with a reason. It is not an error.

**Only certain reads.** A column handle, a `col` node, or a `where` key is a read whatever SQL surrounds it, so the rule does not use the list of functions that OKM2134 needs. A column written as text in `sql` cannot be known, and the rule is silent about it. OKM2134 still asks for the complete list and is unchanged.

**No chain.** PostgreSQL refuses a generated column that reads another generated column, stored or virtual, so there is no copy of a copy to follow.

The rule reads the schema. It needs no roles and no server. The catalog, its hash, and the SQL do not change. The query model now keeps the `.generated()` callback of every generated column, not only of a `tsvector` hidden by default.

Proved in `tests/generated-shows-hidden.test.ts`.
