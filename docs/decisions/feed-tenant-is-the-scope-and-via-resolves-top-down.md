# feed-tenant-is-the-scope-and-via-resolves-top-down — Feed tenant is the scope and via resolves top-down

- **Status:** accepted
- **Area:** runtime, dialects
- **Supersedes:** none

---

Amends `decision:the-change-feed-and-close-tell-the-truth` on what a change carries and on what a scoped consumer reads.

**The problem.** A change carried the stored tenant text, on the function form only, and a `via()` table stored none. A row handler's `delete(key)` could not tell whose key it was. A scoped consumer of a `via()` table had no filter, its row read could not see another tenant's row, and the set difference turned that into a `delete` of another tenant's key.

**The scope object.** `change.tenant`, and `ctx.tenant` on row handlers, is what `for()` takes, typed from the tenancy keys and decoded with the key column's codec. On row handlers it is the key's last change in the batch. It is absent on a truncate and on a table with no tenant. The stored text is unchanged, and old rows are not migrated.

**via() stores a tenant.** `watch.tenant` is set for a `via()` table too. Its triggers join the path, which `via()` limits to three to-one steps, when they write the change and when they build the wake payload.

**Cascades resolve top-down.** PostgreSQL fires a parent's after-statement trigger before the cascade's child trigger. A child whose join finds no parent takes `tenant` from the parent's `delete` row of the same transaction, read once by `(rel, xid)` and hash joined. A parent that the path reads and that writes no such row gets an after-delete `okm_via_mark` trigger. Its rows are under the parent's name, or `name#via` when the parent is fed and the foreign key does not match its feed key. No consumer reads a marker, and the `via()` table's prune removes old ones.

**The scoped filter is strict.** A scoped consumer reads `tenant = its token` and the truncate row. A row change with no tenant is not delivered to it. So an update that points a `via()` row at another tenant, or at no parent, writes a `delete` row for the old tenant before the `update`, or that tenant's consumer would keep the key.

**A snapshot row has a tenant.** The scan takes it from the scope, or on an unscoped client from the tenant columns, along the path for a `via()` table.

**Limits.** Moving a parent to another tenant writes nothing for the rows under it, as before. A push-only `via()` table has no delete rows, so a cascade wakes every listener. The triggers are security invoker: the writing role reads the parents, and `okm_changes` on update and delete.

**Upgrade.** A migration replaces the functions and adds the marker triggers. A `via()` change written before it has no tenant and reaches no scoped consumer.
