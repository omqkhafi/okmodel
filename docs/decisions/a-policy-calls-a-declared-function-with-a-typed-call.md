# a-policy-calls-a-declared-function-with-a-typed-call — A policy calls a declared function with a typed call

- **Status:** accepted
- **Area:** product
- **Supersedes:** none

---

Amends D349 on one rule: a function replace no longer recreates policies.

A policy `using` or `check` takes a typed `fn()` call, as a value (`{ ownerId: currentUser() }`), as a boolean (`using: isMember(ident("orgId"))`), and inside `or()` and `and()` from `okmodel/expr`. Before this, `index-print` had no case for a call, so every form was OKM1060 and a policy that called a function was hand-written `sql` text. That text is not linked to the function, is not moved with it, and breaks `migrate verify`. The next unit, signed session context, generates getter functions that policies call, so the typed call has to work first.

The call prints as `"schema"."name"(args)`. An argument is `ident(field)` or a column handle (the column's SQL name), a string, number or boolean (`quoteLiteral`), null, another call, or an `okmodel/expr` value such as a session handle. Index predicates use the same printer. A policy records the functions its text calls as `calls[]`, the record a trigger already keeps, and the policy depends on each by its full identity (namespace, name, argument types). `calls` is in the document only when the policy calls a function, so a policy without one keeps its hash. A typed call to a function `schema({ functions })` does not declare is OKM1938 ("declare it in schema({ functions }), or write sql text"). OKM1924 was not reused: it is the general "policy declaration" refusal, and this one has its own fix. There is no `external(fn)`. Raw `sql` text stays the escape hatch, and its function edges come from a text scan that matches on an identifier boundary and with the schema: `xtenant(` is not `tenant(`, and `public.tenant()` is not `oke.tenant`. A bare name matches the function whatever its schema, because the text does not say.

Placement moves only what the declaration left at the default. `fn({ namespace })` is kept: a function that names its schema is created there under any `defineConfig({ namespace })`, and its typed call prints that schema. Before, placement moved every function into the config namespace and the call printed the declared one, so the call named a schema the function was not in. The fact is kept on the declaration and read from the built schema, not stored in the catalog, so the hash does not change. The `auditDdl` special case in placement is the same rule: what it creates in its own schema is pinned. The text of a policy that calls a function placed in another schema is rewritten with the function (`"public"."f"(` becomes `"app"."f"(`), and so is the `calls` record.

Replay seals the stored policy text on the scratch connection, and step SQL had been retargeted to the scratch schemas while the stored catalog had not, so any schema-qualified call in a policy failed `migrate verify` with OKM1547. Replay rewrites stored policy text with the same map as step SQL. For a policy statement, and for stored policy text, that map renames a bare `schema.name(` call as well as a quoted one, because Postgres reprints a call to a function in another schema without quotes and the plan's step text comes from that reprint. A routine body keeps its bare names: the server stores a `BEGIN ATOMIC` body as written, and a rewritten name would no longer match it.

A body-only function change is `create or replace function`, which keeps the OID. The plan replaces the function and leaves the policies that call it alone, with no drop and no `--ack OKM1550`. A function that is dropped and created again, and a column whose type changes, still recreate their policies.

Cost is compile time. `connect()` and the hot path are unchanged. The catalog hash changes only for a policy that has a call and for a function with an explicit `namespace` under a non-public config; both were broken before. Issue: none (PR only)
