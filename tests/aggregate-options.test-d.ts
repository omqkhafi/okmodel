/**
 * Result types of the `aggregate` options added in F8.
 */

import { expectTypeOf } from "expect-type";

import { t, gt, gte, not, or, schema, table } from "../src/dialects/pg/index.js";
import type { Connected } from "../src/runtime/types.js";

const sales = table("sales", {
  id: t.uuid().primaryKey(),
  region: t.text(),
  customer: t.text().nullable(),
  amount: t.integer().nullable(),
});

const app = schema({ tables: [sales] });
declare const db: Connected<typeof app>;

const counted = db.sales.count({ distinct: ["customer"] });
expectTypeOf<Awaited<typeof counted>>().toEqualTypeOf<number>();

// @ts-expect-error the list form was removed
void db.sales.aggregate({ countDistinct: ["customer"], limit: 1 });

const named = db.sales.aggregate({
  groupBy: ["region"],
  count: true,
  select: {
    rows: { count: true },
    total: { sum: "amount" },
    mean: { avg: "amount" },
    first: { min: "customer" },
    last: { max: "region" },
  },
  limit: 1,
});
type Named = Awaited<typeof named>[number];
expectTypeOf<Named["region"]>().toEqualTypeOf<string>();
expectTypeOf<Named["count"]>().toEqualTypeOf<number>();
expectTypeOf<Named["rows"]>().toEqualTypeOf<number>();
expectTypeOf<Named["total"]>().toEqualTypeOf<number | null>();
expectTypeOf<Named["mean"]>().toEqualTypeOf<number | null>();
expectTypeOf<Named["first"]>().toEqualTypeOf<string | null>();
expectTypeOf<Named["last"]>().toEqualTypeOf<string | null>();

const distinctCount = db.sales.aggregate({
  groupBy: ["region"],
  select: {
    customers: { count: "customer", distinct: true },
    present: { count: "customer", distinct: false },
    revenue: { sum: "amount" },
    n: { count: true },
  },
  having: { customers: gt(1) },
  orderBy: { customers: "desc" },
  limit: 1,
});
type DistinctCount = Awaited<typeof distinctCount>[number];
expectTypeOf<DistinctCount["customers"]>().toEqualTypeOf<number>();
expectTypeOf<DistinctCount["present"]>().toEqualTypeOf<number>();
expectTypeOf<DistinctCount["n"]>().toEqualTypeOf<number>();
expectTypeOf<DistinctCount["revenue"]>().toEqualTypeOf<number | null>();

// @ts-expect-error distinct belongs on a count that names a field
void db.sales.aggregate({ select: { revenue: { sum: "amount", distinct: true } }, limit: 1 });
// @ts-expect-error distinct belongs on a count that names a field
void db.sales.aggregate({ select: { mean: { avg: "amount", distinct: true } }, limit: 1 });
// @ts-expect-error distinct belongs on a count that names a field
void db.sales.aggregate({ select: { low: { min: "amount", distinct: true } }, limit: 1 });
// @ts-expect-error distinct belongs on a count that names a field
void db.sales.aggregate({ select: { high: { max: "amount", distinct: true } }, limit: 1 });
// @ts-expect-error distinct belongs on a count that names a field
void db.sales.aggregate({ select: { n: { count: true, distinct: true } }, limit: 1 });
void db.sales.aggregate({
  select: {
    // @ts-expect-error distinct takes true or false, not a field list
    customers: { count: "customer", distinct: ["customer"] },
  },
  limit: 1,
});
void db.sales.aggregate({
  select: {
    // @ts-expect-error count names one field
    customers: { count: ["customer"], distinct: true },
  },
  limit: 1,
});

// @ts-expect-error a select entry names a field of the table
void db.sales.aggregate({ select: { x: { max: "nope" } }, limit: 1 });
// @ts-expect-error sum takes a numeric field
void db.sales.aggregate({ select: { x: { sum: "nope" } }, limit: 1 });
// @ts-expect-error a select entry is one function, not a list
void db.sales.aggregate({ select: { x: { sum: ["amount"] } }, limit: 1 });

// having over count, and over the names of select
void db.sales.aggregate({ groupBy: ["region"], having: { count: gte(2) }, limit: 1 });
void db.sales.aggregate({
  groupBy: ["region"],
  select: { total: { sum: "amount" }, first: { min: "customer" } },
  having: { total: gt(10), count: 3, first: not(null) },
  limit: 1,
});
void db.sales.aggregate({
  groupBy: ["region"],
  select: { total: { sum: "amount" } },
  having: or([{ total: null }, { count: gte(2) }]),
  limit: 1,
});
void db.sales.aggregate({ groupBy: ["region"], having: { count: gte(2) } }).all("report");

// @ts-expect-error having names count and the select names only
void db.sales.aggregate({ groupBy: ["region"], having: { nope: gte(2) }, limit: 1 });
void db.sales.aggregate({
  groupBy: ["region"],
  select: { total: { sum: "amount" } },
  // @ts-expect-error amount is a field, not an aggregate name
  having: { amount: gt(1) },
  limit: 1,
});
void db.sales.aggregate({
  groupBy: ["region"],
  select: { total: { sum: "amount" } },
  // @ts-expect-error a sum compares with a number
  having: { total: "ten" },
  limit: 1,
});

const ordered = db.sales.aggregate({
  groupBy: ["region"],
  select: { revenue: { sum: "amount" } },
  orderBy: {
    revenue: { dir: "desc", nulls: "last" },
    count: "asc",
    region: { dir: "asc", nulls: "first" },
  },
  limit: 1,
});
expectTypeOf<keyof Awaited<typeof ordered>[number]>().toEqualTypeOf<"region" | "revenue">();
