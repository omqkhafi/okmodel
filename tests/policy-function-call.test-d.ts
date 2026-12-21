/**
 * A typed `fn()` call is a policy `using` or `check`, as a boolean and as a value, and a column
 * argument is `ident(field)`, a literal, null, or a session handle.
 */

import { expectTypeOf } from "expect-type";

import { fn, type FnCall } from "../src/dialects/pg/fn/index.js";
import { and, or } from "../src/dialects/pg/expr/index.js";
import { ident, schema, sql, table, t } from "../src/dialects/pg/index.js";
import "../src/dialects/pg/policy.js";
import { sessionSettings } from "../src/runtime/session/index.js";

const session = sessionSettings({ userId: { name: "app.user_id", type: "uuid" } });

const isMember = fn("is_member", {
  arguments: [{ name: "org", type: t.uuid() }],
  returns: t.boolean(),
  language: "sql",
  volatility: "stable",
  body: sql`begin atomic select org is not null; end`,
});
const viewer = fn("viewer", {
  returns: t.uuid(),
  language: "sql",
  volatility: "stable",
  body: sql`begin atomic select gen_random_uuid(); end`,
});

expectTypeOf(isMember(ident("orgId"))).toExtend<FnCall>();
expectTypeOf(viewer()).toExtend<FnCall>();

// A call is a whole predicate, a value in a where object, and a part of and() and or().
const notes = table(
  "notes",
  { id: t.uuid().primaryKey(), orgId: t.uuid(), ownerId: t.uuid() },
  {
    policies: () => ({
      boolean: { for: "select", using: isMember(ident("orgId")) },
      value: { for: "select", using: { ownerId: viewer() } },
      handle: { for: "select", using: isMember(session.handles.userId) },
      literal: { for: "select", using: isMember(null) },
      either: { for: "update", using: or([isMember(ident("orgId")), { ownerId: viewer() }]) },
      both: { for: "update", using: and([isMember(ident("orgId")), { ownerId: viewer() }]) },
      write: { for: "insert", check: isMember(ident("orgId")) },
    }),
  },
);
void schema({ functions: [isMember, viewer], tables: [notes] });

// A call takes the declared number of arguments, and a column is `ident`, not a bare string.
// @ts-expect-error `is_member` takes one argument.
isMember(ident("orgId"), ident("ownerId"));
// @ts-expect-error a uuid argument is not a number.
isMember(1);
