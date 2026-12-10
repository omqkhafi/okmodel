/**
 * The tenant key on a row has the type its declared key type gives it (F27).
 *
 * `uuid` and `text` are strings, `int` is a number, and `bigint` is a string
 * (the default bigint codec). Every strategy says the same.
 */

import { expectTypeOf } from "expect-type";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy, compositeTenancy, rlsTenancy } from "../src/runtime/tenancy/index.js";

const notes = table("notes", { id: t.identity(), title: t.text() });

const rlsUuid = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [notes] });
const rlsText = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "text" }), tables: [notes] });
const rlsInt = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "integer" }),
  tables: [notes],
});
const rlsBigint = schema({
  tenancy: rlsTenancy({ key: "tenantId", type: "bigint" }),
  tables: [notes],
});
const columnUuid = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [notes],
});
const columnInt = schema({
  tenancy: columnTenancy({ key: "tenantId", type: "integer" }),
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

/** `for()` takes the type the key declares: a number for `int`, a string for the others. */
function scopes(url: string): void {
  const intClient = connect(url, { schema: columnInt });
  intClient.for({ tenantId: 7 });
  // @ts-expect-error an int key takes a number
  intClient.for({ tenantId: "7" });
  const uuidClient = connect(url, { schema: columnUuid });
  uuidClient.for({ tenantId: "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c21" });
  // @ts-expect-error a uuid key takes a string
  uuidClient.for({ tenantId: 7 });
}

void scopes;
