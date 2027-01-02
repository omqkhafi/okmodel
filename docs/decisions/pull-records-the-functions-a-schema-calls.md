# pull-records-the-functions-a-schema-calls — Pull records the functions a schema calls

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

`okm pull` wrote a call of the user's own function as text, so the planner and the view scratch did not know the order. The migration of a pull failed on an empty database with `function f() does not exist`, and with a view `migrate baseline` and `push` failed on the pulled database. [a-plan-follows-the-links-an-author-writes-as-handles](a-plan-follows-the-links-an-author-writes-as-handles.md) already orders a handle, so pull writes handles.

- The calls come from `pg_depend`: defaults, generated columns, checks, index expressions and predicates, views, and `begin atomic` bodies. PostgreSQL records nothing for a body stored as a string, so pull creates a `LANGUAGE sql` one as `begin atomic` in a temporary schema, inside a transaction it rolls back, and reads what was recorded. A PL/pgSQL body, and one PostgreSQL does not take that way, is read for `name(` outside strings and comments.
- A default, generated column, check, index, and view query is written with the handle where the name is spelled as the handle prints it, so the SQL is unchanged. Any other spelling stays as text.
- A function body is stored byte for byte, and a handle prints `"user"()` where the body says `public."user"()`. The body keeps its text and `dependsOn` takes the function. `dependsOn: [fn]` is a use: it orders the plan, is not in the catalog hash, and two functions may name each other.
- A function a table calls is written in `functions/`, and a view in `views/`, so a table file can import it. Declarations that need each other share a file. A function that names a table declared below it does so in the body callback with `b.reads(table)`, which runs after the modules loaded.
- Two `LANGUAGE sql` functions that call each other have no order: PostgreSQL checks each body when it creates it. Pull says so in its report, and one of them has to be PL/pgSQL for the migration to apply to an empty database.
- The scratch that reprints views turns `check_function_bodies` off. A view needs a function's signature, not a check of its body. PostgreSQL still parses a `begin atomic` body, so its order is unchanged.

Policies and trigger conditions stay text: the plan creates them after every function. A domain check that calls a function is not covered, because a type is created before the functions.
