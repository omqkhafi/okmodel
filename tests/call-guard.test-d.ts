/**
 * `db.use(guarded())` hands back the same kind of client, and the guard's types are public.
 */

import { expectTypeOf } from "expect-type";

import type { Call, CallGuard, CallKind } from "../src/contracts/calls.js";
import { callKinds, guarded } from "../src/contracts/calls.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import type { Connected, TxClient } from "../src/runtime/types.js";

const notes = table("notes", { id: t.text().primaryKey(), body: t.text() });
const app = schema({ casing: "snake", tables: [notes] });
const tenantApp = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});
type Db = Connected<typeof app>;
type TenantDb = Connected<typeof tenantApp>;

expectTypeOf<CallKind>().toEqualTypeOf<"read" | "write" | "raw">();
expectTypeOf<Call["kind"]>().toEqualTypeOf<CallKind>();
expectTypeOf<Call["method"]>().toEqualTypeOf<string>();
expectTypeOf<Call["table"]>().toEqualTypeOf<string | undefined>();
expectTypeOf<NonNullable<Call["scope"]>["tenant"]>().toEqualTypeOf<unknown>();
expectTypeOf<NonNullable<Call["scope"]>["unscoped"]>().toEqualTypeOf<string | undefined>();
expectTypeOf<NonNullable<Call["scope"]>["trusted"]>().toEqualTypeOf<string | undefined>();
expectTypeOf<CallGuard>().toEqualTypeOf<(call: Call) => void>();

// A guard may read the scope. The fields are read-only. `tenant` is unknown:
// a guard is not tied to one schema (`decision:a-guarded-call-carries-its-scope`).
void ((db: Db) =>
  db.use(
    guarded((call) => {
      expectTypeOf(call.scope?.unscoped).toEqualTypeOf<string | undefined>();
      expectTypeOf(call.scope?.trusted).toEqualTypeOf<string | undefined>();
      const tenant = call.scope?.tenant;
      expectTypeOf(tenant).toEqualTypeOf<unknown>();
      void tenant;
    }),
  ));
void ((call: Call) => {
  if (call.scope === undefined) return;
  // @ts-expect-error scope is read-only
  call.scope.unscoped = "x";
});
void ((call: Call) => {
  // @ts-expect-error scope is read-only
  call.scope = undefined;
});

// The old guard, which reads only kind, method, and table, still compiles.
const legacy = (call: {
  readonly kind: CallKind;
  readonly method: string;
  readonly table?: string;
}): void => {
  void call.kind;
  void call.method;
  void call.table;
};
void ((db: Db) => db.use(guarded(legacy)));
expectTypeOf(callKinds.archive).toEqualTypeOf<"write">();

// The root client, a scoped client, and a transaction client each keep their own type.
void ((db: Db) => expectTypeOf(db.use(guarded((call) => void call.kind))).toEqualTypeOf<Db>());
void ((db: TenantDb) => {
  const scoped = db.for({ tenantId: "x" });
  expectTypeOf(scoped.use(guarded(() => undefined))).toEqualTypeOf<typeof scoped>();
});
void ((db: Db) =>
  db.tx((tx) => {
    expectTypeOf(tx.use(guarded(() => undefined))).toEqualTypeOf<TxClient<typeof app, true>>();
    return Promise.resolve();
  }));

// The guard takes a function.
// @ts-expect-error a guard is a function
void ((db: Db) => db.use(guarded("read")));
