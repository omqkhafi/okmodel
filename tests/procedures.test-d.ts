/**
 * Procedure options and `run` inference.
 */

import { expectTypeOf } from "expect-type";

import { fn, type FunctionArgumentInput } from "../src/dialects/pg/fn/index.js";
import { t, sql, type BigintText } from "../src/dialects/pg/index.js";

// @ts-expect-error a procedure has no return type
fn("no_returns", { kind: "procedure", returns: t.integer(), body: sql`select 1` });

// @ts-expect-error a procedure has no volatility
fn("no_volatility", { kind: "procedure", volatility: "stable", body: sql`select 1` });

// An argument type is a column builder. A string is not one. A type-level
// check rather than a `@ts-expect-error`: TypeScript 7 reports a string type
// at two places in the call and 6.0 at one, so no directive holds on both.
expectTypeOf<{
  readonly name: "title";
  readonly type: "text";
}>().not.toExtend<FunctionArgumentInput>();
expectTypeOf<{
  readonly name: "title";
  readonly type: ReturnType<typeof t.text>;
}>().toExtend<FunctionArgumentInput>();

const closeOne = fn("close_one", {
  kind: "procedure",
  arguments: [
    { name: "account", type: t.text() },
    { name: "closed", type: t.integer(), mode: "out" },
    { name: "units", type: t.bigint(), mode: "out" },
  ],
  body: sql`select 1`,
});

type Closed = Awaited<ReturnType<typeof closeOne.run>>;
expectTypeOf<Closed["closed"]>().toEqualTypeOf<number | null>();
expectTypeOf<Closed["units"]>().toEqualTypeOf<BigintText | null>();
