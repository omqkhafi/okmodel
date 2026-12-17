/**
 * numeric and numrange decode NaN, Infinity, and -Infinity, and a numeric the codec cannot
 * read names its column and never repeats the stored text.
 *
 * No database: the codecs run on their own. The Postgres file next to it runs the same values
 * through four drivers.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";

const MARK = "leak-7f3a";

const nums = table("nums", {
  id: t.integer().primaryKey(),
  text: t.numeric(),
  fixed: t.numeric(10, 2),
  float: t.numeric(undefined, undefined, { as: "number" }),
  span: t.numrange(),
  spans: t.nummultirange(),
});
const app = schema({ casing: "snake", tables: [nums] });

function decoderOf(field: string): (wire: string) => unknown {
  const decode = app.model.nums?.columns.find((item) => item.field === field)?.decode;
  if (decode === undefined) throw new Error(`no decoder for ${field}`);
  return decode;
}

function refusal(run: () => unknown): OkmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected the decoder to refuse");
}

test("the string codec reads the three spellings PostgreSQL prints", () => {
  for (const field of ["text", "fixed"]) {
    for (const wire of ["NaN", "Infinity", "-Infinity", "1.50", "-0.001", "0"]) {
      expect(decoderOf(field)(wire)).toBe(wire);
    }
  }
});

test("the number codec reads them as NaN, Infinity, and -Infinity", () => {
  const decode = decoderOf("float");
  expect(decode("NaN")).toBeNaN();
  expect(decode("Infinity")).toBe(Number.POSITIVE_INFINITY);
  expect(decode("-Infinity")).toBe(Number.NEGATIVE_INFINITY);
  expect(decode("1.5")).toBe(1.5);
  expect(decode("-0.25")).toBe(-0.25);
});

test("numrange and nummultirange bounds read them", () => {
  expect(decoderOf("span")("[1,NaN]")).toMatchObject({
    lower: "1",
    upper: "NaN",
    lowerInclusive: true,
    upperInclusive: true,
  });
  expect(decoderOf("span")("[-Infinity,Infinity]")).toMatchObject({
    lower: "-Infinity",
    upper: "Infinity",
    lowerInclusive: true,
    upperInclusive: true,
  });
  expect(decoderOf("span")("(,Infinity)")).toMatchObject({
    lower: null,
    upper: "Infinity",
    lowerInclusive: false,
    upperInclusive: false,
  });
  const many = decoderOf("spans")("{[1,2),[3,NaN]}") as readonly { upper: string | null }[];
  expect(many.map((range) => range.upper)).toEqual(["2", "NaN"]);
});

const unreadable: readonly (readonly [string, string])[] = [
  ["text", MARK],
  ["text", `nan${MARK}`],
  ["text", `+Infinity${MARK}`],
  ["text", `Infinity ${MARK}`],
  ["text", "nan"],
  ["text", ""],
  ["float", MARK],
  ["float", `infinity${MARK}`],
  ["float", `-NaN${MARK}`],
];

for (const [field, wire] of unreadable) {
  test(`${field} refuses ${JSON.stringify(wire)}, names the column, and does not print it`, () => {
    const error = refusal(() => decoderOf(field)(wire));
    expect(error.code).toBe("OKM1210");
    expect(error.message).toStartWith(`Column nums.${field}: numeric read from the server `);
    expect(error.message).toEndWith("The value is not shown.");
    expect(error.table).toBe("nums");
    expect(error.columns).toEqual([field]);
    expect(error.cause).toBeUndefined();
    const everything = JSON.stringify([error.message, error.fix, error.columns]);
    expect(everything).not.toContain(MARK);
  });
}

test("a numrange bound the codec cannot read hides the bound and names the column", () => {
  const error = refusal(() => decoderOf("span")(`[1,${MARK}]`));
  expect(error.code).toBe("OKM1210");
  expect(error.message).toStartWith("Column nums.span: ");
  expect(error.message).toEndWith("The value is not shown.");
  expect(JSON.stringify([error.message, error.fix])).not.toContain(MARK);
});

test("writes still refuse NaN and Infinity, and the message names the caller's value", () => {
  const encode = (field: string, value: unknown) => {
    const column = app.model.nums?.columns.find((item) => item.field === field);
    const run = column?.encode as ((value: unknown) => string) | undefined;
    if (run === undefined) throw new Error(`no encoder for ${field}`);
    return run(value);
  };
  for (const value of ["NaN", "Infinity", "-Infinity"]) {
    const error = refusal(() => encode("text", value));
    expect(error.code).toBe("OKM1210");
    expect(error.message).toContain(value);
  }
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(refusal(() => encode("float", value)).code).toBe("OKM1210");
  }
});
