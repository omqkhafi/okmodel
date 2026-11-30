/**
 * A range write takes the object form without the inclusive flags.
 *
 * At run time the flags default to `[)` and a missing bound is unbounded. The
 * write and filter types say the same. A read still returns the whole object.
 */

import { expectTypeOf } from "expect-type";

import {
  adjacent,
  containedBy,
  contains,
  int4multirange,
  int4range,
  integer,
  overlaps,
  schema,
  t,
  table,
  tstzrange,
  type Range,
} from "../src/dialects/pg/index.js";
import type { ColumnRowOf } from "../src/dialects/pg/column.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const spans = table("spans", {
  id: integer().primaryKey(),
  r: int4range(),
  many: int4multirange(),
  at: tstzrange().nullable(),
});
const app = schema({ casing: "snake", tables: [spans] });

expectTypeOf<ColumnRowOf<ReturnType<typeof t.int4range>>>().toEqualTypeOf<Range<number>>();

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });

  await db.spans.insert({
    id: 1,
    r: { empty: false, lower: 1, upper: 10 },
    many: [{ empty: false, lower: 1 }, { empty: true }],
  });
  await db.spans.insert({ id: 2, r: { empty: false, upper: 10 }, many: [] });
  await db.spans.insert({ id: 3, r: { empty: false }, many: [] });
  await db.spans.insert({
    id: 4,
    r: { empty: false, lower: 1, upper: 10, lowerInclusive: false },
    many: [],
  });
  await db.spans.insert({ id: 5, r: [1, 10], many: [] });
  await db.spans.update({
    where: { id: 1 },
    set: { r: { empty: false, lower: 2, upper: 9 }, at: null },
  });

  await db.spans
    .find({
      where: {
        r: contains({ empty: false, lower: 1, upper: 10 }),
        many: overlaps([{ empty: false, lower: 1 }]),
      },
      limit: 1,
    })
    .all("type test");
  await db.spans.find({ where: { r: containedBy({ empty: false, upper: 4 }) }, limit: 1 });
  await db.spans.find({ where: { r: adjacent({ empty: false, lower: 4 }) }, limit: 1 });

  // The row keeps every field.
  const row = await db.spans.one({ where: { id: 1 } }).required();
  expectTypeOf(row.r).toEqualTypeOf<Range<number>>();
  if (!row.r.empty) {
    expectTypeOf(row.r.lowerInclusive).toEqualTypeOf<boolean>();
    expectTypeOf(row.r.lower).toEqualTypeOf<number | null>();
  }

  // @ts-expect-error an empty range has no bounds
  await db.spans.insert({ id: 6, r: { empty: true, lower: 1 }, many: [] });
  // @ts-expect-error a bound has the subtype of the range
  await db.spans.insert({ id: 7, r: { empty: false, lower: "1" }, many: [] });
  // @ts-expect-error a flag is a boolean
  await db.spans.insert({ id: 8, r: { empty: false, lowerInclusive: "yes" }, many: [] });
  // @ts-expect-error the object form says whether it is empty
  await db.spans.insert({ id: 9, r: { lower: 1, upper: 10 }, many: [] });
  // @ts-expect-error an integer range does not take instants
  await db.spans.update({ where: { id: 1 }, set: { r: { empty: false, lower: new Date() } } });
}

void shapes;
