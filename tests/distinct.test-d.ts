/**
 * `distinct` on `find` and `count`: `true` or a list of the table's fields.
 */

import { expectTypeOf } from "expect-type";

import { t, schema, table } from "../src/dialects/pg/index.js";
import type { Connected } from "../src/runtime/types.js";

const sales = table("sales", {
  id: t.uuid().primaryKey(),
  region: t.text(),
  customer: t.text().nullable(),
  amount: t.integer().nullable(),
});

const app = schema({ tables: [sales] });
declare const db: Connected<typeof app>;

const regions = db.sales.find({ distinct: true, select: ["region", "customer"], limit: 10 });
expectTypeOf<Awaited<typeof regions>>().toEqualTypeOf<
  readonly { readonly region: string; readonly customer: string | null }[]
>();

const latest = db.sales.find({
  distinct: ["customer"],
  orderBy: { customer: "asc", amount: "desc" },
  select: ["customer", "amount"],
  limit: 10,
});
const buyers = db.sales.count({ distinct: ["customer"] });
expectTypeOf<Awaited<typeof buyers>>().toEqualTypeOf<number>();
expectTypeOf<Awaited<typeof latest>[number]>().toEqualTypeOf<{
  readonly customer: string | null;
  readonly amount: number | null;
}>();

// @ts-expect-error distinct is true, not false
void db.sales.find({ distinct: false, select: ["region"], limit: 1 });
// @ts-expect-error distinct takes field names of the table
void db.sales.find({ distinct: ["nope"], orderBy: { region: "asc" }, limit: 1 });
// @ts-expect-error distinctOn was removed
void db.sales.find({ distinctOn: ["region"], orderBy: { region: "asc" }, limit: 1 });
