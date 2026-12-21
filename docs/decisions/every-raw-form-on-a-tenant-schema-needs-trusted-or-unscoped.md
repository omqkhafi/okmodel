# every-raw-form-on-a-tenant-schema-needs-trusted-or-unscoped — Every raw form on a tenant schema needs trusted() or unscoped()

- **Status:** accepted
- **Area:** runtime
- **Supersedes:** none

---

On a schema with tenancy, typed `raw(db, sql, params)`, class `raw(handle, Class, ...)`, and `countOnly` all need `trusted(client, reason)` or `unscoped(reason)`. Without one the call is OKM1702 with the same fix text. Table methods are unchanged.

**Why.** Class raw and `countOnly` wrapped the handle's own rows in the tenant predicate, so they ran on a tenant client without `trusted()`. A subquery or a join in the fragment reads every tenant: `select id, (select count(*) from notes) as n from notes` returned the count of all tenants on column tenancy. Under `rlsTenancy` the database blocks it, but column tenancy and any role that bypasses RLS had no guard. The docs already said raw on a tenant schema needs `trusted()`.

**One rule.** The outer tenant wrap stays, as defence in depth. A class-raw write on a tenant table stays refused, trusted or not. The check runs after the fragment is read and the statement is classified, so a bad statement is still OKM1602 and a root client is still OKM1701. A schema without tenancy is unaffected.

**`trusted()` reaches every form.** `trusted(client, reason)` returns a client whose table handles carry the reason, and `trusted(handle, reason)` marks one handle. A call guard sees `scope.trusted` on every raw form, the safety hatch list sees `trusted`, and a write the observer reports is tagged `trusted: <reason>`. Cost: one symbol read and one comparison per raw call. Nothing runs on the table API, `schema()`, `connect()`, or any hash.

**`hatches.trusted` is enforced.** `trusted()` throws OKM1703 (`forbidden`, `fieldReason: "hatch"`, `fields: { hatch: "trusted", kind }`) when the client's bound `by` value is not in the list, when none is bound, and for the root client. The raw runner checks again before it sends SQL. A hatch that is not listed is not restricted.
