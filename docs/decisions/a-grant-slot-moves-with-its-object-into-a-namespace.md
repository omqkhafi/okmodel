# a-grant-slot-moves-with-its-object-into-a-namespace — A grant slot moves with its object into a namespace

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

`schema()` remembers the `grants` option of a sequence, view, materialized view, function, or procedure in a slot keyed by kind, schema, and name, under the schema it compiled the object into, which is `public`. `defineConfig({ namespace })` then places the object in another schema through `placeCatalog`, and the role pass reads the slot under the placed schema. Only sequences had a move (#872), so a view, a materialized view, a function, or a procedure with `grants` lost them when it was placed: the plan carried no grant for the role the option named, and `okm check` and `okm migrate verify` saw no drift because the declaration and the database agreed on the loss. In a project with `namespace: "billing"`, a custom role named in `grants` held none of the three privileges on a view, a materialized view, and a function on v0.12.1, and holds all three with this change.

There is one move for every slot kind. `grantSlotKind(object)` names the slot kind of a catalog object, and the role pass uses it to read the slot, so the rule for which kinds have a slot and what a procedure is called is written once. `moveGrants(kind, name, from, to)` moves a slot, and `placeCatalog` calls it for every object whose namespace it changed, reading the old and the new schema from the object's own identity. A kind with no slot, a table, a type, a namespace, and an object in a non-static namespace are left out. A table's grants and a type's grants are kept elsewhere and were not affected. `moveSequenceGrants` is replaced by `moveGrants`, and sequence grants behave as before.

The move keeps the semantics of the sequence move: the slot under the old schema is removed, so a second placement of the same catalog object into a different namespace finds nothing to move. No option, error code, or exported name of the package changed.
