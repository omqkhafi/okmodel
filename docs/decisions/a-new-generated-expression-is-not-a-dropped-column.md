# a-new-generated-expression-is-not-a-dropped-column — A new generated expression is not a dropped column

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

A stored generated column holds nothing of its own, so a new expression for it is not data loss. PostgreSQL 17 and later take `alter column ... set expression`. PostgreSQL 15 and 16 cannot, and the plan there is one statement, `alter table ... drop column x, add column x ... generated always as (...) stored`. Its kind is `set-generated`, its class `expand`, and its weight `rewrite`. Two statements would leave the table without the column between them, and reads of it would fail.

OKM1512 and the data loss check (OKM1898) do not count that step. The recogniser asks for both the kind and the exact shape: one drop and one stored generated add of the same name. A `drop column` in any other step is still both.

The statement removes every index, and every constraint of the table, that reads the column. All of them are created again when declared. The planner leaves a drop to the statement only where the catalog itself names the column: an index's `columns`, `include`, or an element's `column`, and a constraint's `columns` or an exclusion element's `column`. Where only SQL text names it, in an expression or a predicate, the plan drops that index or constraint before the statement, in the same form as any other drop, and creates it after. A text match can be wrong: `year` in `extract(year from at)` is not the column `year`, and a plan that trusted it would create an index that still exists. A drop and a create are right either way. The field of `extract` is not read as a column. A foreign key or a view that reads the column keeps its own drop and create.

`okm push` and `okm check` pass the server's major from 17, not from 19, so both plan `set expression` there. A change between stored and virtual, or of the column's type or collation, keeps its earlier path.
