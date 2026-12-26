# a-new-generated-expression-is-not-a-dropped-column — A new generated expression is not a dropped column

- **Status:** accepted
- **Area:** tooling, dialects
- **Supersedes:** none

---

A stored generated column holds nothing of its own, so a new expression for it is not data loss. PostgreSQL 17 and later take `alter column ... set expression`. PostgreSQL 15 and 16 cannot, and the plan there is one statement, `alter table ... drop column x, add column x ... generated always as (...) stored`. Its kind is `set-generated`, its class `expand`, and its weight `rewrite`. Two statements would leave the table without the column between them, and reads of it would fail.

OKM1512 and the data loss check (OKM1898) do not count that step. The recogniser asks for both the kind and the exact shape: one drop and one stored generated add of the same name. A `drop column` in any other step is still both.

The statement removes every index, and every constraint of the table, that reads the column. The plan does not drop them, and creates the declared ones again after it. A foreign key or a view that reads the column keeps its own drop and create. An index on an expression records no column in the catalog, so the planner also reads the expression text for the column name.

`okm push` and `okm check` pass the server's major from 17, not from 19, so both plan `set expression` there. A change between stored and virtual, or of the column's type or collation, keeps its earlier path.
