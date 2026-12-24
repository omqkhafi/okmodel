# a-sequence-one-column-uses-lives-in-its-table-s-namespace — A sequence one column uses lives in its table's namespace

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

A table's `namespace` option moved identity sequences and nothing else. A `sequence().column()` stayed in the catalog namespace, so `owned by` failed on a fresh database (PostgreSQL lets a column own only a sequence of its own schema), and after `alter table ... set schema` later steps still named the sequence where it was, although PostgreSQL had moved it.

The rule is by use, not by declaration. A sequence that exactly one column draws from belongs to that column and lives in its table's schema. A sequence that several columns use, or none, stays in the catalog namespace. That covers a name used by tables in different namespaces: it is not refused, because sharing one numbering across tables is an ordinary declaration, and such a sequence has no one schema to follow. It gets no `owned by` unless every table that uses it is in the sequence's schema. A counter series follows the same rule for its counter table and `okm_next_` function, and each trigger function lives with its table.

A `nextval()` default names a schema only when the table or the sequence is outside the catalog namespace, so a schema that declares no table namespace keeps its hash and its SQL. Introspection writes the same text whatever the search path, and a replay retargets it to its scratch schema.

Moving a table writes no sequence step for a sequence it carries. A sequence that changes schema for another reason, such as a second column starting to use it, is released with `owned by none` and moved with `set schema`, which keeps its value.
