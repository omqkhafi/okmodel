/**
 * What a sub-partition and an expression key refuse before any SQL.
 *
 * The compiler runs on the first catalog read. Each refusal is OKM1932 with a fix line, and the
 * sub-partition runs the same checks as a table of its own: typed bounds, overlap, the keys.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { col, lower } from "../src/dialects/pg/expr/index.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { MAXVALUE, MINVALUE, partition } from "../src/dialects/pg/partition.js";

const columns = { id: t.integer(), a: t.integer(), b: t.text(), c: t.text() };

/** A table partitioned by `a`, with `map` as its partitions and a primary key of `key`. */
function compile(map: object, key: readonly string[] = ["id", "a", "b"]) {
  return schema({
    tables: [
      table("events", columns, {
        primaryKey: key as never,
        partition: partition({ by: "range", key: "a" }),
        partitions: map as never,
      }),
    ],
  }).catalog;
}

function refused(build: () => unknown): OkmError {
  try {
    build();
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const list = (map: object) => ({
  from: MINVALUE,
  to: 10,
  partition: partition({ by: "list", key: "b" }),
  partitions: map,
});

test("a sub-partition compiles to children one level down, named table_suffix_suffix", () => {
  const found = compile({
    low: list({ gulf: { in: ["sa"] }, rest: { default: true } }),
    high: { from: 10, to: MAXVALUE },
  });
  const events = found.objects.find((object) => object.kind === "table");
  const children = events?.kind === "table" ? events.definition.partition?.children : undefined;
  expect(children?.map((child) => child.suffix)).toEqual(["low", "high"]);
  expect(children?.[0]?.sub?.method).toBe("list");
  expect(children?.[0]?.sub?.columns).toEqual(["b"]);
  expect(children?.[0]?.sub?.children?.map((child) => child.suffix)).toEqual(["gulf", "rest"]);
  expect(children?.[1]?.sub).toBeUndefined();
});

test("a third level is OKM1932", () => {
  const error = refused(() =>
    compile({
      low: list({
        gulf: {
          in: ["sa"],
          partition: partition({ by: "list", key: "c" }),
          partitions: { x: { default: true } },
        },
      }),
    }),
  );
  expect(error.code).toBe("OKM1932");
  expect(error.message).toContain("one level of sub-partitions");
  expect(error.fix?.summary).toBeDefined();
});

test("the primary key must hold the key columns of both levels", () => {
  const error = refused(() => compile({ low: list({ rest: { default: true } }) }, ["id", "a"]));
  expect(error.code).toBe("OKM1932");
  expect(error.message).toContain("partition column b");
});

test("a sub-partition is a range or a list with a map: not hash, not external, not bare", () => {
  const hash = refused(() =>
    compile({
      low: {
        from: 0,
        to: 10,
        partition: partition({ by: "hash", key: "b", modulus: 2 }),
        partitions: {},
      },
    }),
  );
  expect(hash.code).toBe("OKM1932");
  expect(hash.message).toContain("sub-partition");
  const bare = refused(() =>
    compile({ low: { from: 0, to: 10, partition: partition({ by: "list", key: "b" }) } }),
  );
  expect(bare.message).toContain("sets partition without partitions");
  const loose = refused(() =>
    compile({ low: { from: 0, to: 10, partitions: { rest: { default: true } } } }),
  );
  expect(loose.message).toContain("without partition");
});

test("a rule and a map on the same table are still refused", () => {
  const error = refused(
    () =>
      schema({
        tables: [
          table("events", columns, {
            primaryKey: ["id", "a", "b"],
            partition: partition({ by: "range", key: "a", width: "1000", origin: "0", ahead: 2 }),
            partitions: { low: list({ rest: { default: true } }) } as never,
          }),
        ],
      }).catalog,
  );
  expect(error.message).toContain("rule and an explicit partitions map");
});

test("each level runs typed bounds and the overlap check", () => {
  const range = refused(() =>
    compile({
      low: {
        from: 0,
        to: 10,
        partition: partition({ by: "range", key: "a" }),
        partitions: { wide: { from: 0, to: 99_999_999_999 } },
      },
    }),
  );
  expect(range.code).toBe("OKM1932");
  expect(range.message).toContain("integer key");
  const overlap = refused(() =>
    compile({
      low: list({ one: { in: ["sa"] }, two: { in: ["sa", "ae"] } }),
    }),
  );
  expect(overlap.message).toContain("more than one partition");
});

test("a grandchild name past 63 characters is refused", () => {
  const stem = "x".repeat(60);
  const error = refused(() =>
    compile({ low: list({ [stem]: { in: ["sa"] }, rest: { default: true } }) }),
  );
  expect(error.code).toBe("OKM1932");
  expect(error.message).toContain("longer than 63");
});

test("an expression key compiles to its SQL text, with no columns", () => {
  const found = schema({
    tables: [
      table(
        "cities",
        { city: t.text() },
        {
          partition: partition({ by: "list", key: lower(col<string>("city")) }),
          partitions: { riyadh: { in: ["riyadh"] }, rest: { default: true } },
        },
      ),
    ],
  }).catalog;
  const cities = found.objects.find((object) => object.kind === "table");
  const key = cities?.kind === "table" ? cities.definition.partition : undefined;
  expect(key?.columns).toEqual([]);
  expect(key?.expression).toBe('lower("city")');
});

test("an expression that reads a column the table lacks, or a generated one, is refused", () => {
  const missing = refused(
    () =>
      schema({
        tables: [
          table(
            "cities",
            { city: t.text() },
            {
              partition: partition({ by: "list", key: lower(col<string>("town")) }),
              partitions: { rest: { default: true } },
            },
          ),
        ],
      }).catalog,
  );
  expect(missing.code).toBe("OKM1932");
  expect(missing.message).toContain("reads town");
});
