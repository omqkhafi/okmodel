# an-expression-partition-key-is-one-okmodel-expr-value — An expression partition key is one okmodel/expr value

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

`partition({ by, key })` takes column names or one expression from `okmodel/expr`, such as `lower(col<string>("city"))`. A mix of columns and an expression, or two expressions, is OKM1932. A primary key or a unique constraint on a table with an expression key is OKM1932 too, because the server cannot make either hold an expression. An expression key has no `every` rule.

Bounds and list values are checked as far as the type of the expression allows (`lower` is text, `length` an integer, `cast` the type it names) and reuse `typedText`. An expression whose type is not known keeps its value as a quoted literal, and the server reads it against the real type. The catalog holds `expression` on the partition, with an empty column list. `okm check` compares it after the server prints it back, through the reprint that expression indexes use, so a spelling is never drift.

Pruning needs a query that repeats the expression. `find` does not add it, because OKM cannot know the caller meant the key. The handbook shows a `fragment` recipe.

`okm pull` writes the key as `okmodel/expr` code when its text is a form the helpers build (a column, a literal, `lower`, `upper`, `length`, `coalesce`, `nullif`, a known cast, arithmetic). A token it does not read refuses the whole key, nothing is guessed, and the table is written plain with its key named under `not imported`. The planner leaves a live expression-partitioned table alone when the declaration is plain, so `okm check` stays clean for it.
