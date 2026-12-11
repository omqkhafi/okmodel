/**
 * `t.composite` and `t.range` are compile errors, and the values keep the row types.
 *
 * The two builders left `t`. A composite or range type is a value imported from
 * `okmodel/pg/composite` or `okmodel/pg/range`, and the column it makes has the same row type the
 * builder gave.
 */

import { expectTypeOf } from "expect-type";

import { composite } from "../src/dialects/pg/composite.js";
import * as pg from "../src/dialects/pg/index.js";
import { schema, t, table, sql } from "../src/dialects/pg/index.js";
import type { Range } from "../src/dialects/pg/index.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import type { Connected } from "../src/runtime/types.js";

// @ts-expect-error `t.composite` is no longer a builder
t.composite("address", { city: t.text() });
// @ts-expect-error `t.range` is no longer a builder
t.range("span", { subtype: t.integer() });
// @ts-expect-error `okmodel/pg` no longer exports composite
void pg.composite;
// @ts-expect-error `okmodel/pg` no longer exports range
void pg.range;

// The built-in range columns, enum, and domain stay on `t`.
void t.int4range();
void t.tstzmultirange();
void t.enum("mood", ["happy", "sad"]);
void t.domain("slug", t.text(), sql`VALUE <> ''`);

const address = composite("address", { street: t.text(), zip: t.text().nullable() });
const geo = composite("geo", { lat: t.integer(), lng: t.integer() });
const place = composite("place", { name: t.text(), geo });
const window = rangeType("booking_window", { subtype: t.integer() });

const venues = table("venues", {
  id: t.integer().primaryKey(),
  home: address,
  work: address.nullable(),
  homes: address.array(),
  place,
  window,
  spans: window.multi(),
});

const app = schema({ tables: [venues] });
declare const db: Connected<typeof app>;

declare const row: Awaited<ReturnType<typeof db.venues.one>>;
expectTypeOf(row!.home.street).toEqualTypeOf<string>();
expectTypeOf(row!.home.zip).toEqualTypeOf<string | null>();
expectTypeOf(row!.work).toBeNullable();
expectTypeOf(row!.place.geo.lat).toEqualTypeOf<number>();
expectTypeOf(row!.homes[0]!.street).toEqualTypeOf<string>();
expectTypeOf(row!.window).toMatchTypeOf<Range<number>>();
