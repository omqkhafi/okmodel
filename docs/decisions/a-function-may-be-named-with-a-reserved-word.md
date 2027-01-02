# a-function-may-be-named-with-a-reserved-word — A function may be named with a reserved word

- **Status:** accepted
- **Area:** contracts
- **Supersedes:** none

---

A function, a procedure, and their arguments may be named with a reserved word, as a column may. `functionObject`, and the call a trigger, an event trigger, or a policy records, no longer raise OKM1122 for it. Before this, one `public."user"()` ended `okm pull` with nothing written.

The other choice was to list such a function under `not pulled yet`, with every trigger, view, policy, generated column, and default that needs it, and to record them all in `.okm/pull.json` so that check and push leave them alone. The name is accepted because every statement that names a user's function quotes it: the DDL, a typed `fn()` call, and a procedure call. An expression that calls one is stored as PostgreSQL prints it, quoted. Nothing is left out, so there is nothing to track.

Two readers of SQL text had to learn this. A volatile default is found through quotes, so `"user"()` takes the split `add column` steps. Pull orders its scratch replay by the names in a body, and a bare reserved word there is syntax, not a call.

Table, index, constraint, trigger, view, policy, type, and namespace names keep OKM1122. Each is its own change.

The planner creates functions after the tables. A default, a generated column, a check, or an index that calls a function of the schema loads on an empty database when the call is a handle, which is what `okm pull` writes ([pull-records-the-functions-a-schema-calls](pull-records-the-functions-a-schema-calls.md)). The same call written as text does not, whatever the function's name.
