/**
 * The tenant key on a row has the type its declared key type gives it (F27).
 *
 * `uuid` and `text` are strings, `int` is a number, and `bigint` is a string
 * (the default bigint codec). Every strategy says the same.
 */

import { expectTypeOf } from "expect-type";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { columnTenancy, compositeTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";

const notes = table("notes", { id: t.identity(), title: t.text() });

const rlsUuid = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [notes] });
const rlsText = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "text" }), tables: [notes] });
const rlsInt = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "int" }), tables: [notes] });
const rlsBigint = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "bigint" }),
  tables: [notes],
});
const columnUuid = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});
const columnInt = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "int" }),
  tables: [notes],
});
const compositeUuid = schema({
  tenancy: compositeTenancy({ key: ["orgId", "tenantId"], type: "uuid" }),
  tables: [notes],
});

type Key<S extends { readonly "~byName": { readonly notes: { readonly "~row": object } } }> =
  S["~byName"]["notes"]["~row"] extends { readonly tenantId: infer K } ? K : never;

expectTypeOf<Key<typeof rlsUuid>>().toEqualTypeOf<string>();
expectTypeOf<Key<typeof rlsText>>().toEqualTypeOf<string>();
expectTypeOf<Key<typeof rlsInt>>().toEqualTypeOf<number>();
expectTypeOf<Key<typeof rlsBigint>>().toEqualTypeOf<string>();
expectTypeOf<Key<typeof columnUuid>>().toEqualTypeOf<string>();
expectTypeOf<Key<typeof columnInt>>().toEqualTypeOf<number>();
expectTypeOf<Key<typeof compositeUuid>>().toEqualTypeOf<string>();
