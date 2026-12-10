/**
 * `countOnly` returns the row count and nothing else.
 *
 * A parameter type outside the proof's list does not compile. A class beside
 * `countOnly` does not compile.
 */

import { expectTypeOf } from "expect-type";

import { countOnly, fragment, raw, type CountRows } from "okmodel/pg";

declare const db: { readonly runs: object };

const rows = await raw(
  db.runs,
  countOnly(["uuid", "uuid", "bigint"]),
  "write",
  fragment`update runs set owner = ${"owner"}::uuid where id = ${"id"}::uuid and fence = ${"1"}::bigint returning 1 as n`,
);

expectTypeOf(rows).toEqualTypeOf<CountRows>();
expectTypeOf<keyof CountRows>().toEqualTypeOf<"length">();
expectTypeOf(rows.length).toEqualTypeOf<number>();

// @ts-expect-error a count has no cells
rows[0];

// @ts-expect-error citext is not a parameter type
countOnly(["citext"]);

declare const outside: readonly string[];
// @ts-expect-error the list is the closed parameter types, not any string
countOnly(outside);

class Claim {
  n = 0;
}

// @ts-expect-error countOnly takes the place of the result class
raw(db.runs, countOnly(["uuid"]), Claim, fragment`select ${"id"}::uuid`);

// @ts-expect-error countOnly takes the place of the result class
raw(db.runs, Claim, countOnly(["uuid"]), fragment`select 1`);
