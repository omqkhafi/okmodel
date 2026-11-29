/**
 * Quote-aware scans over SQL text. No database.
 */

import { expect, test } from "bun:test";

import { closingParen, literalEnd, splitTop, unwrapGroup } from "../src/dialects/pg/sql-scan.js";

test("a quoted string, a quoted identifier, and a dollar body are one token", () => {
  expect(literalEnd("'a''b' x", 0)).toBe(6);
  expect(literalEnd('"a""b" x', 0)).toBe(6);
  expect(literalEnd("$q$ ) $q$ x", 0)).toBe(9);
  expect(literalEnd("$1 x", 0)).toBe(0);
  expect(literalEnd("abc", 1)).toBe(1);
  expect(literalEnd("'open", 0)).toBe(5);
});

test("a closing parenthesis inside quoted text does not close the group", () => {
  const text = `(tstzrange("a)", "b(", '[)') with &&)`;
  expect(closingParen(text, 0)).toBe(text.length - 1);
  expect(closingParen("(a, (b), 'c)')", 0)).toBe(13);
  expect(closingParen("(unclosed", 0)).toBe(9);
});

test("splitTop splits at commas outside parentheses and quoted text", () => {
  expect(splitTop(`"a,b" with =, tstzrange(x, y, '[,)') with &&, ($q$,$q$) with =`)).toEqual([
    '"a,b" with =',
    "tstzrange(x, y, '[,)') with &&",
    "($q$,$q$) with =",
  ]);
  expect(splitTop("a, , b")).toEqual(["a", "b"]);
  expect(splitTop(`'it''s, ok', "q""r,s"`)).toEqual([`'it''s, ok'`, `"q""r,s"`]);
});

test("unwrapGroup takes the leading group and leaves other text alone", () => {
  expect(unwrapGroup(`( x <> ')' ) trailing`)).toBe(` x <> ')' `);
  expect(unwrapGroup("plain")).toBe("plain");
  expect(unwrapGroup("(open")).toBe("(open");
});
