/**
 * Typed partition bounds are checked when the catalog compiles, before any SQL.
 *
 * A bound is a value of the key column's type. A tuple has one value for each key column. An
 * overlap names both partitions. Every refusal here is OKM1932, OKM1812, or OKM1120, the codes
 * the partition declaration already had.
 */

import { expect, test } from "bun:test";

import type { PartitionBound } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { MAXVALUE, MINVALUE, partition } from "../src/dialects/pg/partition.js";
import {
  boundCheck,
  boundSql,
  parseBound,
  pullRule,
  sameBound,
} from "../src/dialects/pg/partition-compile.js";

type Parts = Record<string, unknown>;

function ranged(parts: Parts, key: "id" | readonly ["a", "b"] = "id", minPostgres?: 15 | 16 | 17) {
  const columns =
    key === "id"
      ? { id: t.integer(), body: t.text() }
      : { a: t.integer(), b: t.integer(), body: t.text() };
  return schema({
    ...(minPostgres === undefined ? {} : { minPostgres }),
    tables: [
      table("events", columns, {
        primaryKey: key === "id" ? ["id"] : ["a", "b"],
        partition: partition({ by: "range", key: key as never }),
        partitions: parts as never,
      }),
    ],
  });
}

function bounds(app: { readonly catalog: { readonly objects: readonly unknown[] } }) {
  const found = app.catalog.objects.find(
    (object) => (object as { kind: string }).kind === "table",
  ) as { definition: { partition?: { children?: { suffix: string; bound: PartitionBound }[] } } };
  return found.definition.partition?.children ?? [];
}

function refusal(build: () => unknown): OkmError {
  try {
    build();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("an integer range takes numbers and bigints and prints them as numbers", () => {
  const app = ranged({
    low: { from: MINVALUE, to: 100 },
    mid: { from: 100, to: 200n },
    high: { from: 200, to: MAXVALUE },
  });
  const children = bounds(app);
  expect(children[1]?.bound).toEqual({ kind: "range", from: "100", to: "200" });
  expect(children[0]?.bound).toEqual({
    kind: "range",
    from: [{ keyword: "MINVALUE" }],
    to: "100",
  });
  expect(boundSql(children[0]?.bound as PartitionBound, ["int4"])).toBe(
    "for values from (MINVALUE) to (100)",
  );
  expect(boundSql(children[2]?.bound as PartitionBound, ["int4"])).toBe(
    "for values from (200) to (MAXVALUE)",
  );
});

test("a tuple has one value for each key column and compares column by column", () => {
  const app = ranged(
    {
      a: { from: [MINVALUE, MINVALUE], to: [1, MINVALUE] },
      b: { from: [1, MINVALUE], to: [2, MINVALUE] },
      c: { from: [2, MINVALUE], to: [MAXVALUE, MAXVALUE] },
    },
    ["a", "b"],
  );
  const children = bounds(app);
  expect(boundSql(children[1]?.bound as PartitionBound, ["int4", "int4"])).toBe(
    "for values from (1, MINVALUE) to (2, MINVALUE)",
  );
  expect(boundCheck(["a", "b"], ["int4", "int4"], children[1]?.bound as PartitionBound)).toBe(
    '"a" >= 1 and "a" < 2',
  );
  const pair = {
    kind: "range" as const,
    from: ["1", "5"],
    to: ["2", "5"],
  };
  expect(boundCheck(["a", "b"], ["int4", "int4"], pair)).toBe(
    '("a", "b") >= (1, 5) and ("a", "b") < (2, 5)',
  );
});

test("a tuple of the wrong length is OKM1932 and names the partition", () => {
  for (const [from, to] of [
    [1, 2],
    [[1], [2, MINVALUE]],
    [
      [1, MINVALUE, 3],
      [2, MINVALUE, 3],
    ],
  ]) {
    const error = refusal(() => ranged({ p: { from, to } }, ["a", "b"]).catalog);
    expect(error.code).toBe("OKM1932");
    expect(error.message).toContain("events.p");
    expect(error.message).toContain("key columns");
  }
  expect(refusal(() => ranged({ p: { from: [1, 2], to: [2, 3] } }).catalog).code).toBe("OKM1932");
});

test("an overlap is refused with both partition names, for one column and for two", () => {
  const single = refusal(
    () => ranged({ a: { from: 0, to: 100 }, b: { from: 50, to: 150 } }).catalog,
  );
  expect(single.code).toBe("OKM1932");
  expect(single.message).toContain("partitions a and b overlap");
  const multi = refusal(
    () =>
      ranged(
        {
          one: { from: [1, MINVALUE], to: [3, MINVALUE] },
          two: { from: [2, 5], to: [4, MINVALUE] },
        },
        ["a", "b"],
      ).catalog,
  );
  expect(multi.message).toContain("partitions one and two overlap");
  // The same first column is not an overlap when the second column separates the ranges.
  const apart = ranged(
    {
      low: { from: [1, MINVALUE], to: [1, 10] },
      high: { from: [1, 10], to: [1, MAXVALUE] },
    },
    ["a", "b"],
  );
  expect(bounds(apart)).toHaveLength(2);
});

test("a gap between ranges is allowed", () => {
  const app = ranged({ a: { from: 0, to: 10 }, b: { from: 20, to: 30 } });
  expect(bounds(app)).toHaveLength(2);
});

test("a bound that is not a value of the key column's type is refused before SQL", () => {
  for (const value of ["100", 1.5, null, Number.NaN, "1); drop table x; --", {}]) {
    expect(refusal(() => ranged({ p: { from: value, to: 1000 } }).catalog).code).toBe("OKM1932");
  }
  const text = schema({
    tables: [
      table("tags", { name: t.text() }, {
        primaryKey: ["name"],
        partition: partition({ by: "range", key: "name" }),
        partitions: { low: { from: "a", to: 5 } },
      } as never),
    ],
  });
  expect(refusal(() => text.catalog).message).toContain("text");
});

test("a temporal bound is an ISO string and is validated", () => {
  const dated = (from: unknown) =>
    schema({
      tables: [
        table("days", { day: t.date() }, {
          primaryKey: ["day"],
          partition: partition({ by: "range", key: "day" }),
          partitions: { p: { from, to: "2027-01-01" } },
        } as never),
      ],
    });
  expect(bounds(dated("2026-01-01"))[0]?.bound).toEqual({
    kind: "range",
    from: "2026-01-01",
    to: "2027-01-01",
  });
  for (const bad of ["tomorrow", "2026-1-1", 20260101]) {
    expect(refusal(() => dated(bad).catalog).code).toBe("OKM1932");
  }
  const zoned = schema({
    tables: [
      table("stamps", { at: t.timestamptz() }, {
        primaryKey: ["at"],
        partition: partition({ by: "range", key: "at", timeZone: "UTC" }),
        partitions: { p: { from: "not a time", to: "2027-01-01" } },
      } as never),
    ],
  });
  expect(refusal(() => zoned.catalog).message).toContain("not a time");
});

test("a range bound is never NULL, and a list may hold NULL only on a nullable key", () => {
  expect(refusal(() => ranged({ p: { from: null, to: 10 } }).catalog).message).toContain("NULL");
  const listed = (nullable: boolean) =>
    schema({
      tables: [
        table("kinds", { kind: nullable ? t.text().nullable() : t.text(), id: t.integer() }, {
          partition: partition({ by: "list", key: "kind" }),
          partitions: { none: { in: [null] }, some: { in: ["a"] } },
        } as never),
      ],
    });
  const error = refusal(() => listed(false).catalog);
  expect(error.code).toBe("OKM1932");
  expect(error.message).toContain("NOT NULL");
  expect(bounds(listed(true))[0]?.bound).toEqual({ kind: "list", values: [null] });
  expect(boundSql({ kind: "list", values: ["a", null] }, ["text"])).toBe(
    "for values in ('a', null)",
  );
  expect(boundCheck(["kind"], ["text"], { kind: "list", values: ["a", null] })).toBe(
    `"kind" in ('a') or "kind" is null`,
  );
});

test("a list key is one column", () => {
  const error = refusal(
    () =>
      schema({
        tables: [
          table(
            "pairs",
            { a: t.text(), b: t.text() },
            {
              primaryKey: ["a", "b"],
              partition: partition({ by: "list", key: ["a", "b"] }),
              partitions: { x: { in: ["1"] } },
            },
          ),
        ],
      }).catalog,
  );
  expect(error.code).toBe("OKM1932");
  expect(error.message).toContain("42P17");
});

test("an exclusion on a partitioned table needs PostgreSQL 17", () => {
  const build = (minPostgres?: number) =>
    schema({
      ...(minPostgres === undefined ? {} : { minPostgres }),
      tables: [
        table(
          "bookings",
          { room: t.integer(), during: t.tstzrange() },
          {
            primaryKey: ["room", "during"],
            partition: partition({ by: "hash", key: "room", modulus: 2 }),
            exclusions: (columns) => ({
              noDouble: {
                on: [
                  [columns.room, "eq"],
                  [columns.during, "overlaps"],
                ],
              },
            }),
          },
        ),
      ],
    });
  for (const major of [15, 16]) {
    const error = refusal(() => build(major).catalog);
    expect(error.code).toBe("OKM1812");
    expect(error.message).toContain("PostgreSQL 17");
  }
  expect(build(17).catalog.objects.length).toBeGreaterThan(0);
});

test("partition() refuses a key it does not know", () => {
  const error = refusal(() => partition({ by: "hash", key: "id", modulus: 2, nope: 1 } as never));
  expect(error.code).toBe("OKM1120");
  expect(error.message).toContain("nope");
});

test("bounds read from the server compare equal to the declared ones", () => {
  const live = parseBound("FOR VALUES FROM (1, MINVALUE) TO (2, MINVALUE)");
  const declared = bounds(ranged({ p: { from: [1, MINVALUE], to: [2, MINVALUE] } }, ["a", "b"]))[0]
    ?.bound;
  expect(live).toEqual(declared);
  expect(sameBound(live as PartitionBound, declared as PartitionBound)).toBe(true);
  expect(parseBound("FOR VALUES FROM (MINVALUE) TO (10)")).toEqual({
    kind: "range",
    from: [{ keyword: "MINVALUE" }],
    to: "10",
  });
  expect(parseBound("FOR VALUES IN ('a, b', NULL, 'NULL')")).toEqual({
    kind: "list",
    values: ["a, b", null, "NULL"],
  });
  expect(parseBound(String.raw`FOR VALUES IN (E'a,''\\', 'b')`)).toEqual({
    kind: "list",
    values: ["a,'\\", "b"],
  });
});

test("a rule is written for children it reproduces now, and not for any other", () => {
  const months = [
    ["2026_01", "2026-01-01 00:00:00+00", "2026-02-01 00:00:00+00"],
    ["2026_02", "2026-02-01 00:00:00+00", "2026-03-01 00:00:00+00"],
    ["2026_03", "2026-03-01 00:00:00+00", "2026-04-01 00:00:00+00"],
  ].map(([suffix, from, to]) => ({
    suffix: suffix as string,
    bound: { kind: "range" as const, from: from as string, to: to as string },
  }));
  const now = Temporal.Instant.from("2026-02-10T00:00:00Z") as never;
  expect(pullRule(months, "timestamptz", now)).toEqual({
    every: "month",
    from: "2026-01-01",
    ahead: 1,
    at: "UTC",
  });
  // A gap, a width that is not a calendar width, or a clock the children do not reach: no rule.
  expect(pullRule([months[0], months[2]] as never, "timestamptz", now)).toBeUndefined();
  expect(
    pullRule(months, "timestamptz", Temporal.Instant.from("2027-06-01T00:00:00Z") as never),
  ).toBeUndefined();
  const odd = months.map((child) => ({
    ...child,
    bound: { ...child.bound, to: child.bound.to.replace("-01 00:", "-01 06:") },
  }));
  expect(pullRule(odd, "timestamptz", now)).toBeUndefined();
});

/** A one-column table partitioned on `column`, by range or list. */
function keyed(column: unknown, by: "range" | "list", parts: Parts) {
  return schema({
    tables: [
      table("e", { k: column as never, v: t.text() }, {
        primaryKey: ["k"],
        partition: partition({ by, key: "k" }),
        partitions: parts as never,
      } as never),
    ],
  });
}

test("an integer bound must fit the column's width", () => {
  for (const [column, edge, past] of [
    [t.smallint(), 32767, 32768],
    [t.integer(), 2147483647, 2147483648],
    [t.bigint({ as: "bigint" }), 9223372036854775807n, 9223372036854775808n],
  ] as const) {
    expect(bounds(keyed(column as never, "range", { a: { from: 0, to: edge } }))).toHaveLength(1);
    const error = refusal(
      () => keyed(column as never, "range", { a: { from: 0, to: past } }).catalog,
    );
    expect(error.code).toBe("OKM1932");
    expect(error.message).toContain("Partition e.a");
    expect(error.message).toContain("key k");
  }
  expect(
    refusal(() => keyed(t.smallint(), "range", { a: { from: -32769, to: 0 } }).catalog).code,
  ).toBe("OKM1932");
  expect(refusal(() => keyed(t.smallint(), "list", { a: { in: [40000] } }).catalog).code).toBe(
    "OKM1932",
  );
});

test("a rule on an integer key cannot make a bound past the column's width", () => {
  const rule = (every: string) =>
    schema({
      tables: [
        table("e", { k: t.smallint(), v: t.text() }, {
          primaryKey: ["k"],
          partition: partition({ by: "range", key: "k", width: every, origin: "0", ahead: 2 }),
        } as never),
      ],
    });
  expect(bounds(rule("1000"))).toHaveLength(2);
  expect(refusal(() => rule("20000").catalog).code).toBe("OKM1932");
});

test("a date bound must be a day of the calendar", () => {
  const range = (from: string, to: string) => keyed(t.date(), "range", { a: { from, to } });
  expect(bounds(range("2024-02-29", "2024-03-01"))).toHaveLength(1);
  for (const bad of [
    "2026-13-45",
    "2026-02-30",
    "2025-02-29",
    "1900-02-29",
    "2026-00-10",
    "2026-04-31",
    "0000-01-01",
  ]) {
    const error = refusal(() => range("2026-01-01", bad).catalog);
    expect(error.code).toBe("OKM1932");
    expect(error.message).toContain(bad);
  }
  expect(bounds(range("2000-02-29", "2000-03-01"))).toHaveLength(1);
});

test("a numeric bound is decimal text that fits the precision and scale, printed as the server does", () => {
  const edge = (column: unknown, from: string, to: string) =>
    (bounds(keyed(column, "range", { a: { from, to } }))[0]?.bound ?? {}) as {
      from: string;
      to: string;
    };
  expect(edge(t.numeric(4, 2) as never, "0", "99.99")).toEqual({
    kind: "range",
    from: "0.00",
    to: "99.99",
  } as never);
  expect(edge(t.numeric(4, 2) as never, "-1.5", "+2.005")).toMatchObject({
    from: "-1.50",
    to: "2.01",
  });
  expect(edge(t.numeric(10) as never, "007", "1.4")).toMatchObject({ from: "7", to: "1" });
  expect(edge(t.numeric() as never, ".5", "12.50")).toMatchObject({ from: "0.5", to: "12.50" });
  for (const bad of ["abc", "", ".", "1e3", "NaN", "1,5", "99999.5", "100", "99.995"]) {
    const error = refusal(
      () => keyed(t.numeric(4, 2) as never, "range", { a: { from: "0", to: bad } }).catalog,
    );
    expect(error.code).toBe("OKM1932");
  }
  expect(
    refusal(() => keyed(t.numeric(4, 2) as never, "range", { a: { from: 0, to: "1" } }).catalog)
      .code,
  ).toBe("OKM1932");
  expect(
    refusal(() => keyed(t.numeric(4, 2) as never, "range", { a: { from: "0", to: 1 } }).catalog)
      .code,
  ).toBe("OKM1932");
});

test("a uuid key takes 32 hex digits and keeps the lower-case grouped form", () => {
  const id = "0F8FAD5B-D9CB-469F-A165-70867728950E";
  const [child] = bounds(
    keyed(t.uuid() as never, "list", { a: { in: [id, "0f8fad5bd9cb469fa16570867728950f"] } }),
  );
  expect(child?.bound).toEqual({
    kind: "list",
    values: ["0f8fad5b-d9cb-469f-a165-70867728950e", "0f8fad5b-d9cb-469f-a165-70867728950f"],
  });
  for (const bad of [
    "xyz",
    "",
    "0f8fad5b-d9cb-469f-a165-70867728950",
    "0f8fad5bd9cb-469f-a165-70867728950e",
    "{0f8fad5b-d9cb-469f-a165-70867728950e}",
    5,
  ]) {
    expect(refusal(() => keyed(t.uuid() as never, "list", { a: { in: [bad] } }).catalog).code).toBe(
      "OKM1932",
    );
  }
});

test("a boolean list key takes true and false, and text is refused in the same words", () => {
  const [yes, no] = bounds(
    keyed(t.boolean() as never, "list", { a: { in: [true] }, b: { in: [false] } }),
  );
  expect(yes?.bound).toEqual({ kind: "list", values: ["true"] });
  expect(no?.bound).toEqual({ kind: "list", values: ["false"] });
  for (const bad of ["true", "t", 1, 0, null]) {
    const error = refusal(() => keyed(t.boolean() as never, "list", { a: { in: [bad] } }).catalog);
    expect(error.code).toBe("OKM1932");
  }
  expect(
    refusal(() => keyed(t.boolean() as never, "list", { a: { in: ["true"] } }).catalog).message,
  ).toContain("Partition e.a has true for the boolean key k.");
});

test("a bound that is not an integer prints quoted, and an integer prints bare only inside its width", () => {
  expect(boundSql({ kind: "range", from: "0", to: "32767" }, ["smallint"])).toBe(
    "for values from (0) to (32767)",
  );
  expect(boundSql({ kind: "range", from: "0", to: "40000" }, ["smallint"])).toBe(
    "for values from (0) to ('40000')",
  );
  expect(boundCheck(["k"], ["int4"], { kind: "range", from: "0", to: "3000000000" })).toBe(
    `"k" >= 0 and "k" < '3000000000'`,
  );
});

test("text and other keys the compiler cannot order are left to the server for overlap", () => {
  const app = keyed(t.text(), "range", { a: { from: "a", to: "m" }, b: { from: "k", to: "z" } });
  expect(bounds(app)).toHaveLength(2);
});
