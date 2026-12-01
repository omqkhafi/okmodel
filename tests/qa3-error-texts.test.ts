/**
 * QA round 3 error texts: a string input is named as a string, so
 * `"true"` is never printed as if it were `true`.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { boolean, integer, timestamptz } from "../src/dialects/pg/index.js";
import { loadTimeCodecs } from "../src/dialects/pg/time.js";

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return error.message;
    throw error;
  }
  throw new Error("expected OKM1210");
}

const NAMED = { flags: { b: boolean() } } as const;

test('a string "true" on a boolean column is named as a string, not as true', () => {
  const encode = NAMED.flags.b.state.named?.("flags.b") as (value: never) => string;
  expect(messageOf(() => encode("true" as never))).toBe(
    'Field flags.b takes true or false, not the string "true".',
  );
  expect(messageOf(() => encode(1 as never))).toBe(
    "Field flags.b takes true or false, not the number 1.",
  );
  expect(messageOf(() => boolean().encode("false" as never))).toBe(
    'boolean takes true or false, not the string "false".',
  );
});

test("a number outside the range of an integer column is named as a number", () => {
  expect(messageOf(() => integer().encode(1.5 as never))).toBe(
    "integer takes an integer from -2147483648 to 2147483647, not the number 1.5.",
  );
});

test("a string on an integer column is named as a string", () => {
  expect(messageOf(() => integer().encode("5" as never))).toBe(
    'integer takes an integer from -2147483648 to 2147483647, not the string "5".',
  );
});

test("a string on a Date-mode time column is named as a string", async () => {
  await loadTimeCodecs();
  expect(messageOf(() => timestamptz({ mode: "date" }).encode("2024-01-01" as never))).toBe(
    'timestamptz takes a valid Date, not the string "2024-01-01".',
  );
});
