/** The signed session's types: no `name`, `tenancy.tenant` only on rlsTenancy, the shape of `hatches`. */

import { expectTypeOf } from "expect-type";

import { sessionSettings } from "../src/runtime/session/index.js";
import { columnTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";

const keys = ["k".repeat(40)];

// The two refused `hatches` calls stay on one line each: TypeScript 6 reports a failed overload at the
// call, TypeScript 7 at the property, and one line under `@ts-expect-error` covers both.
const kind = { kind: { type: "text" } } as const;
const signed = { keys };

sessionSettings(
  { kind: { type: "text" }, scopes: { type: "text[]" } },
  { signed: { keys, maxAge: "30s" }, hatches: { by: "kind", unscoped: ["system"] } },
);

// @ts-expect-error a signed setting has no name: it lives inside the context
sessionSettings({ kind: { name: "app.kind", type: "text" } }, { signed: { keys } });

// @ts-expect-error `by` names a declared setting
sessionSettings(kind, { signed, hatches: { by: "other", unscoped: ["a"] } });

sessionSettings(
  { kind: { type: "text" } },
  { signed: { keys }, hatches: { by: "kind", trusted: ["a"] } },
);

sessionSettings(
  { kind: { name: "app.kind", type: "text" } },
  { hatches: { by: "kind", unscoped: ["a"], trusted: ["a", "b"] } },
);

// @ts-expect-error `trusted` is a list of kinds
sessionSettings(kind, { signed, hatches: { by: "kind", trusted: "a" } });

const rls = rlsTenancy({ key: "tenantId", type: "uuid" });
expectTypeOf(rls.tenant).not.toBeAny();

const column = columnTenancy({ key: "tenantId", type: "uuid" });
// @ts-expect-error columnTenancy has no tenant expression
void column.tenant;
