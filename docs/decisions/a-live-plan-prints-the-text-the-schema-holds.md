# a-live-plan-prints-the-text-the-schema-holds — A live plan prints the text the schema holds

- **Status:** accepted
- **Area:** tooling
- **Supersedes:** none

---

`okm generate` and `okm migrate plan` reprint both catalogs on a reachable target, so two spellings of one expression are not a migration. The planner then printed the statements from the reprint, and one schema change gave two files: `set default -5` without a target and `set default '-5'::integer` with one. D329 promised one, and only the picklist planner kept to it.

**The reprint compares, the schema prints.** With `PlanRequest.authored`, a field of a definition that the server prints the same way on both sides takes the schema's text on both sides. Every new or changed object is printed from the schema's definition. This happens once, in `planSides`, after the moves and the renames, so a renamed object is compared under the name the schema declares. It is one field at a time, so a column that changes its nullability does not set its default again.

**What stays as the server reported it.** Dependencies, because PostgreSQL knows what a view reads. A table's definition, because the partitions the database holds are read into it, so a partition key expression is still the reprint.

**A change only the server sees is a change.** When a column goes from `varchar` to `text`, the default `'q'` is the same text in both schemas and stays `'q'::character varying` in the database until it is set again. The live plan sets it. The offline plan cannot know, so there the two files still differ.

**Renames.** A rename that puts a name PostgreSQL has to quote into an expression now quotes it. Quotes a name no longer needs are not a difference.

`okm check` and `okm push` pass no `authored` and compare and print as before.
