/**
 * Every accepted form of `composite()` and `rangeType()`.
 *
 * Each case builds its tables from the two constructors it is given. The 0.11 run passes
 * `t.composite` and `t.range`, the value run passes the functions from `okmodel/pg/composite` and
 * `okmodel/pg/range`, so one list drove both. The catalog hash and the planned SQL of each case
 * were recorded on 0.11 (`hashes.json`) and must not change.
 */

import { t, table, sql } from "../../../src/dialects/pg/index.js";

/** The two constructors, whichever spelling provides them. */
export type Ctors = {
  readonly composite: (name: string, fields: Record<string, never>, options?: object) => any;
  readonly rangeType: (name: string, options: object) => any;
};

/** One declared form. */
export type FormCase = {
  readonly name: string;
  readonly build: (c: Ctors) => readonly object[];
};

const f = (value: unknown): never => value as never;

/** Composite forms: every field and column shape `t.composite` took. */
export const COMPOSITE_FORMS: readonly FormCase[] = [
  {
    name: "composite flat fields",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        home: composite("address", { street: f(t.text()), city: f(t.text()) }),
      }),
    ],
  },
  {
    name: "composite nullable field and nullable column",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        home: composite("address", { street: f(t.text()), zip: f(t.text().nullable()) }).nullable(),
      }),
    ],
  },
  {
    name: "composite field comments",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        home: composite("address", { street: f(t.text().comment("road")), city: f(t.text()) }),
      }),
    ],
  },
  {
    name: "composite type comment and grants",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        home: composite(
          "address",
          { street: f(t.text()) },
          { comment: "a postal address", grants: { app: "read" } },
        ),
      }),
    ],
  },
  {
    name: "composite nested",
    build: ({ composite }) => {
      const geo = composite("geo", { lat: f(t.integer()), lng: f(t.integer()) });
      return [
        table("places", {
          id: t.identity(),
          place: composite("place", { name: f(t.text()), geo: f(geo) }),
        }),
      ];
    },
  },
  {
    name: "composite array field",
    build: ({ composite }) => [
      table("items", {
        id: t.identity(),
        tagged: composite("tagged", { label: f(t.text()), tags: f(t.text().array()) }),
      }),
    ],
  },
  {
    name: "composite column array",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        homes: composite("address", { street: f(t.text()), city: f(t.text()) }).array(),
      }),
    ],
  },
  {
    name: "composite unsafe numeric and bigint fields",
    build: ({ composite }) => [
      table("ledger", {
        id: t.identity(),
        amount: composite("money", { cents: f(t.bigint()), rate: f(t.numeric()) }),
      }),
    ],
  },
  {
    name: "composite enum and domain fields",
    build: ({ composite }) => [
      table("orders", {
        id: t.identity(),
        shipping: composite("shipping", {
          kind: f(t.enum("ship_kind", ["air", "sea"])),
          code: f(t.domain("ship_code", t.text(), sql`length(VALUE) > 0`)),
        }),
      }),
    ],
  },
  {
    name: "composite renamed field",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        home: composite("address", { street: f(t.text().renamedFrom("road")) }),
      }),
    ],
  },
  {
    name: "composite column default",
    build: ({ composite }) => [
      table("people", {
        id: t.identity(),
        home: composite("address", { street: f(t.text()), city: f(t.text()) }).default({
          street: "Main",
          city: "Rome",
        }),
      }),
    ],
  },
  {
    name: "composite used by two tables",
    build: ({ composite }) => {
      const address = composite("address", { street: f(t.text()), city: f(t.text()) });
      return [
        table("people", { id: t.identity(), home: address }),
        table("offices", { id: t.identity(), site: address.nullable() }),
      ];
    },
  },
];

/** Range forms: every option and column shape `t.range` took. */
export const RANGE_FORMS: readonly FormCase[] = [
  {
    name: "range integer subtype",
    build: ({ rangeType }) => [
      table("seats", { id: t.identity(), span: rangeType("seat_span", { subtype: t.integer() }) }),
    ],
  },
  {
    name: "range timestamptz subtype",
    build: ({ rangeType }) => [
      table("bookings", {
        id: t.identity(),
        window: rangeType("booking_window", { subtype: t.timestamptz() }),
      }),
    ],
  },
  {
    name: "range subtypeDiff",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        span: rangeType("seat_span", { subtype: t.integer(), subtypeDiff: "int4range_subdiff" }),
      }),
    ],
  },
  {
    name: "range collation on a text subtype",
    build: ({ rangeType }) => [
      table("names", {
        id: t.identity(),
        span: rangeType("name_span", { subtype: t.text(), collation: '"C"' }),
      }),
    ],
  },
  {
    name: "range multirangeName",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        span: rangeType("seat_span", { subtype: t.integer(), multirangeName: "seat_spans" }),
      }),
    ],
  },
  {
    name: "range comment and grants",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        span: rangeType("seat_span", {
          subtype: t.integer(),
          comment: "a span of seats",
          grants: { app: "read" },
        }),
      }),
    ],
  },
  {
    name: "range renamedFrom",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        span: rangeType("seat_range", { subtype: t.integer(), renamedFrom: "seat_span" }),
      }),
    ],
  },
  {
    name: "range nullable column",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        span: rangeType("seat_span", { subtype: t.integer() }).nullable(),
      }),
    ],
  },
  {
    name: "range multi column",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        spans: rangeType("seat_span", { subtype: t.integer() }).multi(),
      }),
    ],
  },
  {
    name: "range array column",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        spans: rangeType("seat_span", { subtype: t.integer() }).array(),
      }),
    ],
  },
  {
    name: "range domain subtype",
    build: ({ rangeType }) => [
      table("seats", {
        id: t.identity(),
        span: rangeType("pos_span", {
          subtype: t.domain("pos_int", t.integer(), sql`VALUE > 0`),
        }),
      }),
    ],
  },
  {
    name: "range in an exclusion",
    build: ({ rangeType }) => [
      table(
        "bookings",
        {
          id: t.identity(),
          room: t.integer(),
          window: rangeType("booking_window", { subtype: t.timestamptz() }),
        },
        {
          exclusions: (columns: any) => ({ clash: { on: [[columns.window, "overlaps"]] } }),
        } as never,
      ),
    ],
  },
  {
    name: "range used by two tables",
    build: ({ rangeType }) => {
      const span = rangeType("seat_span", { subtype: t.integer() });
      return [
        table("rows_a", { id: t.identity(), span }),
        table("rows_b", { id: t.identity(), span: span.nullable() }),
      ];
    },
  },
];

export const ALL_FORMS: readonly FormCase[] = [...COMPOSITE_FORMS, ...RANGE_FORMS];
