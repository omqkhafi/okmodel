/**
 * Every `okmodel/expr` helper that reads a value of the row takes a column handle, and an
 * expression of a wrong type is still refused.
 */

import { expectTypeOf } from "expect-type";

import {
  and,
  atTimeZone,
  caseWhen,
  cast,
  coalesce,
  col,
  extract,
  field,
  includes,
  jsonText,
  lower,
  now,
  nullif,
  or,
  rangeAgg,
  setting,
  setweight,
  type Expr,
  type ImmutableExpr,
  type Timestamp,
  type Timestamptz,
} from "../src/dialects/pg/expr/index.js";
import { gt, t } from "../src/dialects/pg/index.js";
import type { ColumnHandle } from "../src/dialects/pg/table.js";

declare const c: ColumnHandle;
declare function generated(expression: ImmutableExpr): void;

const ts = col<Timestamptz>("ts");
const tn = col<Timestamp>("tn");
const n = col<number>("n");
const s = col<string>("s");

// A generated column takes each of them, built from a handle.
t.text().generated((h) => setweight(h.doc!, "A"));
t.integer().generated((h) => extract("year", h.at!));
t.timestamp().generated((h) => atTimeZone(h.at!, "UTC"));

// field
expectTypeOf(field(c, "city")).toEqualTypeOf<Expr<unknown, boolean, "immutable">>();
expectTypeOf(field<string, false>(col("home"), "city")).toEqualTypeOf<
  Expr<string, false, "immutable">
>();
// @ts-expect-error a stable expression is not a composite operand
field(setting("app.x", "text"), "city");
// @ts-expect-error a string is not a composite
field("home", "city");

// and, or
generated(and([c, { n: gt(1) }]));
generated(or([c, col<boolean>("b")]));
// @ts-expect-error a non-boolean expression is not a part
and([c, n]);
// @ts-expect-error a non-boolean expression is not a part
or([c, s]);

// rangeAgg
expectTypeOf(rangeAgg(c)).toEqualTypeOf<Expr<unknown, boolean, "volatile">>();
expectTypeOf(rangeAgg(col("during"))).toEqualTypeOf<Expr<unknown, boolean, "volatile">>();
// @ts-expect-error a string is not a range
rangeAgg("during");

// setweight
expectTypeOf(setweight(c, "A")).toEqualTypeOf<Expr<string, boolean, "immutable">>();
expectTypeOf(setweight(s, "A")).toEqualTypeOf<Expr<string, boolean, "immutable">>();
// @ts-expect-error a string is not a tsvector
setweight("doc", "A");

// coalesce: the typed operand names the result; handles alone fit where a handle does.
expectTypeOf(coalesce(c, "x")).toEqualTypeOf<Expr<string, false, "immutable">>();
expectTypeOf(coalesce(c, c)).toEqualTypeOf<Expr<never, false, "immutable">>();
expectTypeOf(lower(coalesce(c, c))).toEqualTypeOf<Expr<string, false, "immutable">>();
generated(extract("year", coalesce(c, c)));
// @ts-expect-error the number operand still types the result
lower(coalesce(c, n));

// nullif
expectTypeOf(nullif(c, "x")).toEqualTypeOf<Expr<string, true, "immutable">>();
expectTypeOf(nullif(s, c)).toEqualTypeOf<Expr<string, true, "immutable">>();
// @ts-expect-error the result of a number stays a number
lower(nullif(n, c));

// caseWhen
expectTypeOf(caseWhen([[{ n: gt(1) }, c]], "x")).toEqualTypeOf<Expr<string, false, "immutable">>();
expectTypeOf(lower(caseWhen([[{ n: gt(1) }, c]], c))).toEqualTypeOf<
  Expr<string, false, "immutable">
>();
// @ts-expect-error a number arm still types the result
lower(caseWhen([[{ n: gt(1) }, n]], c));

// cast
expectTypeOf(cast(c, "text")).toEqualTypeOf<Expr<string, false, "immutable">>();
expectTypeOf(cast(c, "date")).toMatchTypeOf<Expr<unknown, false, "stable">>();
expectTypeOf(cast(ts, "text")).toEqualTypeOf<Expr<string, false, "stable">>();
// @ts-expect-error an object is not an operand
cast({}, "text");

// jsonText
expectTypeOf(jsonText(c, "k")).toEqualTypeOf<Expr<string, true, "immutable">>();
expectTypeOf(jsonText(col("meta"), "k")).toEqualTypeOf<Expr<string, true, "immutable">>();
// @ts-expect-error a string is not a jsonb operand
jsonText("meta", "k");

// extract
expectTypeOf(extract("year", c)).toEqualTypeOf<Expr<number, false, "immutable">>();
expectTypeOf(extract("year", ts)).toEqualTypeOf<Expr<number, false, "stable">>();
expectTypeOf(extract("year", tn)).toEqualTypeOf<Expr<number, false, "immutable">>();
// @ts-expect-error a number has no parts
extract("year", n);
// @ts-expect-error text has no parts
extract("year", s);

// atTimeZone
expectTypeOf(atTimeZone(c, "UTC")).toEqualTypeOf<Expr<Timestamp, false, "immutable">>();
expectTypeOf(atTimeZone(ts, "UTC")).toEqualTypeOf<Expr<Timestamp, false, "immutable">>();
expectTypeOf(atTimeZone(now(), "UTC")).toEqualTypeOf<Expr<Timestamp, false, "stable">>();
// @ts-expect-error atTimeZone reads a timestamptz
atTimeZone(tn, "UTC");

// includes
expectTypeOf(includes(c, "a")).toEqualTypeOf<Expr<boolean, false, "immutable">>();
expectTypeOf(includes(c, c)).toEqualTypeOf<Expr<boolean, false, "immutable">>();
expectTypeOf(includes(setting("app.ids", "text[]"), c)).toEqualTypeOf<
  Expr<boolean, false, "stable">
>();
// @ts-expect-error a number is not an element
includes(c, n);
// @ts-expect-error text is not a list
includes(s, c);
