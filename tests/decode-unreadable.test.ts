/**
 * A codec that cannot read text from the server never repeats it.
 *
 * Stored values reach logs through an error message (OKM1210). Every decode path that refused
 * with the wire text now names the type and the rule, and a table column adds `table.field`.
 * No database: the codecs run on their own.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { loadTimeCodecs } from "../src/dialects/pg/time.js";

await loadTimeCodecs();

const MARK = "leak-7f3a";

const kinds = table("kinds", {
  id: t.integer().primaryKey(),
  flag: t.boolean(),
  body: t.bytea(),
  big: t.bigint({ as: "number" }),
  small: t.smallint(),
  size: t.integer(),
  ratio: t.double(),
  day: t.date({ mode: "temporal" }),
  at: t.timestamptz({ mode: "temporal" }),
});
const app = schema({ casing: "snake", tables: [kinds] });

function decoderOf(field: string): (wire: string) => unknown {
  const column = app.model.kinds?.columns.find((item) => item.field === field);
  const decode = column?.decode;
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

const cases: readonly (readonly [string, string, string])[] = [
  ["flag", `${MARK}`, "boolean read from the server must be true, false, t, f, 1, or 0"],
  ["body", `${MARK}`, "bytea read from the server must be \\x followed by an even number"],
  ["body", `\\x${MARK}`, "bytea_output must be hex"],
  ["big", `${MARK}`, "bigint read from the server must be an integer with no leading zeros"],
  ["big", "9007199254740993", "when as is number"],
  ["small", "99999", "smallint read from the server must be an integer from -32768 to 32767"],
  ["size", `${MARK}`, "integer read from the server must be an integer, for example 0 or -12"],
  ["day", `${MARK}`, "date read from the server must be YYYY-MM-DD"],
  ["at", `${MARK}`, "timestamptz read from the server must be an ISO-8601 instant"],
];

for (const [field, wire, rule] of cases) {
  test(`${field} refuses ${JSON.stringify(wire)} without repeating it`, () => {
    const error = refusal(() => decoderOf(field)(wire));
    expect(error.code).toBe("OKM1210");
    expect(error.message).toStartWith(`Column kinds.${field}: `);
    expect(error.message).toContain(rule);
    expect(error.message).not.toContain(wire);
    expect(error.message).not.toContain(MARK);
    expect(error.table).toBe("kinds");
    expect(error.columns).toEqual([field]);
  });
}

test("a double names the column and says the value is not shown", () => {
  const error = refusal(() => decoderOf("ratio")("nope"));
  expect(error.message).toBe(
    "Column kinds.ratio: double read from the server must be a finite number. The value is not shown.",
  );
});

test("a column builder's own decode names the type and not the column", () => {
  const error = refusal(() => t.bytea().decode(`${MARK}`));
  expect(error.message).toStartWith("bytea read from the server must be");
  expect(error.message).not.toContain(MARK);
  expect(error.table).toBeUndefined();
});
