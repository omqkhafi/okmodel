/**
 * The partition key reader of `okm pull`: the forms `okmodel/expr` builds come back as code, and
 * any other text is refused whole.
 */

import { expect, test } from "bun:test";

import { keyCode } from "../src/tooling/migrate/pull-key-expr.js";

const columns = (sql: string) => {
  const known: Record<string, { field: string; type: string }> = {
    city_name: { field: "cityName", type: "text" },
    qty: { field: "qty", type: "integer" },
    at: { field: "at", type: "timestamp with time zone" },
  };
  return known[sql];
};

test("a function over a column reads back as the call, with the field name", () => {
  expect(keyCode("lower(city_name)", columns)).toEqual({
    code: `lower(col<string>("cityName"))`,
    helpers: ["col", "lower"],
    type: "text",
  });
  expect(keyCode("length(city_name)", columns)?.type).toBe("integer");
});

test("arithmetic, a cast, and coalesce read back", () => {
  expect(keyCode("(qty + 1)", columns)?.code).toBe(`add(col<number>("qty"), 1)`);
  expect(keyCode("(city_name)::text", columns)?.code).toBe(`cast(col<string>("cityName"), "text")`);
  expect(keyCode("COALESCE(qty, 0)", columns)?.code).toBe(`coalesce(col<number>("qty"), 0)`);
  expect(keyCode("(at)::date", columns)?.type).toBe("date");
});

test("a key the helpers cannot build is refused whole", () => {
  for (const text of [
    "(city_name || 'x'::text)",
    "date_trunc('day'::text, at)",
    "lower(unknown_column)",
    "lower(city_name",
    "qty > 1",
    "lower(city_name) extra",
  ]) {
    expect(keyCode(text, columns)).toBeUndefined();
  }
});
