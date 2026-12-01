/**
 * R3-04: how a total reads back, by the column that was totalled.
 *
 * An integer column adds up in bigint, so its total can pass 2^53 with no
 * single value near it. That case is checked here without 4 million rows.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { bigint, integer, numeric, schema, smallint, table } from "../src/dialects/pg/index.js";
import { totalDecode } from "../src/runtime/numeric-type.js";

const app = schema({
  tables: [
    table("t", {
      id: integer().primaryKey(),
      small: smallint(),
      int: integer(),
      big: bigint({ as: "number" }),
      text: bigint({ as: "string" }),
      dec: numeric(10, 2, { as: "number" }),
    }),
  ],
});

function column(field: string) {
  const found = app.model.t?.columns.find((item) => item.field === field);
  if (found === undefined) throw new Error(field);
  return found;
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error;
  }
  throw new Error("expected OKM1210");
}

test("an integer column refuses a total past the safe range, on either side", () => {
  for (const field of ["small", "int", "big"]) {
    const decode = totalDecode(column(field), "sum");
    expect(decode("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
    expect(decode("-9007199254740991")).toBe(Number.MIN_SAFE_INTEGER);
    expect(refusal(() => decode("9007199254740992")).code).toBe("OKM1210");
    expect(refusal(() => decode("-9007199254740992")).code).toBe("OKM1210");
    expect(refusal(() => decode("9223372036854775807")).message).toContain("when as is number");
  }
});

test("avg refuses an unsafe whole part, and a string column keeps every digit", () => {
  const avg = totalDecode(column("int"), "avg");
  expect(avg("2147483647.5000000000000000")).toBe(2147483647.5);
  expect(refusal(() => avg("4611686018427387904.0000000000000000")).code).toBe("OKM1210");
  expect(totalDecode(column("text"), "sum")("9223372036854775808")).toBe("9223372036854775808");
});

test("a numeric number column stays a plain number, as its codec documents", () => {
  expect(totalDecode(column("dec"), "sum")("123456789012345678.50")).toBe(123456789012345680);
});
