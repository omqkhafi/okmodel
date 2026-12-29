# a-plan-follows-the-links-an-author-writes-as-handles — A plan follows the links an author writes as handles

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

The planner creates tables, then functions, then views. That fails on an empty database when a default, check, generated column, or index calls a declared function, or when a function body reads a view.

Each catalog object may carry `uses`: the declared functions, views, and tables its SQL names. The compiler reads them from the handles the author wrote (`${fn}`, `${view}`, a typed call) and never from text. `uses` is separate from `dependencies`. Dependencies are a graph without cycles, drive the recreate rules, and are part of the catalog hash. `uses` may form a cycle, and it is left out of the hash and of the startup catalog, so a database that is already applied keeps its hash. A migration's catalog snapshot stores it, so a later drop is ordered too. `okm push` plans from a live database, which has no handles, and reads the same links from `pg_depend`.

A plan is reordered only when an object holds such a link, and then only by the moves the links need. A schema without one keeps its plan byte for byte. When a table and a function need each other, the default or the generated column that calls the function gets a statement of its own after the function. A PL/pgSQL body is read when it first runs, so it may be created before what it names when nothing else breaks the circle. What is left is OKM1026, and the message names both objects.

`default(mk())` is refused with OKM1060 and the `sql` form. A default is a value or SQL text, and accepting a call there would be a second way to write one thing.

A snapshot written before this change holds no `uses`. Removing a function together with its caller from such a snapshot keeps the old order.
