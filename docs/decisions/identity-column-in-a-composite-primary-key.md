# identity-column-in-a-composite-primary-key — Identity column in a composite primary key

- **Status:** accepted
- **Area:** dialects, tooling
- **Supersedes:** none

---

An identity builder (`t.identity()`, `t.integerIdentity()`) is its own primary key only when the table has no `primaryKey` list that holds it. A list that holds the column is the key and the column adds none, so `seq: t.identity()` beside `primaryKey: ["orgId", "seq"]` is one composite key and `seq` keeps its own sequence. A list that leaves the identity column out is still OKM1020 as two primary keys, and the message says to add the column to `primaryKey`. A second column-level `.primaryKey()` beside an identity column is still refused.

Tenancy is unchanged: it drops the column's own key mark and widens the key to `(id, tenantId)`, which is this rule. The catalog of a table whose identity column is its single key has the same hash as before, and the same table with `primaryKey: ["id"]` has that hash too.

`okm pull` writes an identity column of the primary key with its builder, and writes a `primaryKey` list unless the identity column is the whole key. A table written by `rlsTenancy()` comes back as `id: t.identity()` with no list. `columnTenancy()` and `compositeTenancy()` leave nothing for pull to recognize, so their key columns are written in the list.

**Breaking.** None for a schema that was accepted. A schema that was refused as two primary keys is accepted when the list holds the identity column, and the pull report no longer lists that column and its key as not pulled.
