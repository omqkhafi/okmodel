/**
 * Quote-aware scans over SQL text. No database.
 */

import { expect, test } from "bun:test";

import {
  closingParen,
  foldSqlWords,
  literalAt,
  literalEnd,
  splitTop,
  stripComments,
  unwrapGroup,
} from "../src/dialects/sql-scan.js";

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

test("an E string ends at the first quote a backslash does not escape", () => {
  expect(literalEnd(String.raw`E'a\'b' x`, 0)).toBe(7);
  expect(literalEnd(String.raw`e'\\' x`, 0)).toBe(5);
  expect(literalEnd(String.raw`E'\'''' x`, 0)).toBe(7);
  expect(literalAt(String.raw`E'\''' x`, 0)).toEqual({ index: 8, open: true });
  expect(literalEnd(String.raw`'a\' x`, 0)).toBe(4);
  expect(literalAt(String.raw`E'open\'`, 0)).toEqual({ index: 8, open: true });
  expect(literalAt("E'open\\", 0)).toEqual({ index: 7, open: true });
  // `U&` strings and identifiers end like the plain forms.
  expect(literalEnd(String.raw`U&'d\0061t' x`, 2)).toBe(11);
  expect(literalEnd('U&"a""b" x', 2)).toBe(8);
});

test("an E that ends a word does not start an escape string", () => {
  expect(literalAt(String.raw`ae'a\' x`, 1)).toBeUndefined();
  expect(literalEnd(String.raw`ae'a\' x`, 2)).toBe(6);
  expect(literalAt("x$e'a'", 2)).toBeUndefined();
});

test("a dollar quote starts only where a word does not end", () => {
  expect(literalAt("x$a$ integer", 1)).toBeUndefined();
  expect(literalAt("x1$a$", 2)).toBeUndefined();
  expect(literalAt("é$a$", 1)).toBeUndefined();
  expect(literalAt("a$b$c$b$", 1)).toBeUndefined();
  expect(literalAt("$1", 0)).toBeUndefined();
  expect(literalAt("$1$ x $1$", 0)).toBeUndefined();
  expect(literalEnd("$a$ x $a$ y", 0)).toBe(9);
  expect(literalEnd("$é$ x $é$ y", 0)).toBe(9);
  expect(literalEnd("$_1$ x $_1$ y", 0)).toBe(11);
  expect(literalEnd("(x, $$ ) $$)", 4)).toBe(11);
  expect(splitTop("add column x$a$ integer, drop column y, add column z$a$ integer")).toHaveLength(
    3,
  );
});

test("unquoted words fold and literals, tags, and comments keep their case", () => {
  const sql = `ALTER TABLE "Public"."T" ADD COLUMN x TEXT DEFAULT $Q$ $q$ Drop $Q$, DROP COLUMN note`;
  expect(foldSqlWords(sql)).toBe(
    `alter table "Public"."T" add column x text default $Q$ $q$ Drop $Q$, drop column note`,
  );
  expect(foldSqlWords(`SELECT E'KEEP', 'Keep', "Keep" -- KEEP\n`)).toBe(
    `select E'KEEP', 'Keep', "Keep" -- KEEP\n`,
  );
  expect(foldSqlWords(`e'AbC' "Xy" /* DROP */ DROP`)).toBe(`e'AbC' "Xy" /* DROP */ drop`);
  const masked = foldSqlWords(`with s as (select 'delete', "delete", $q$ delete $q$) select 1`, {
    mask: true,
  });
  expect(masked).toBe(`with s as (select '      ', "      ", $q$        $q$) select 1`);
  expect(masked).not.toContain("delete");
  expect(foldSqlWords(`WITH c AS (SELECT 1) DELETE FROM t`, { mask: true })).toBe(
    `with c as (select 1) delete from t`,
  );
});

test("comments are removed once, nested, and never inside quoted text", () => {
  const clean = (sql: string): string => stripComments(sql).text;
  expect(clean("a/* x /* y */ z */b")).toBe("a b");
  expect(clean("a -- x\nb")).toBe("a  \nb");
  expect(clean('"x--" /* c */ y')).toBe('"x--"   y');
  expect(clean('"a/*" b "*/"')).toBe('"a/*" b "*/"');
  expect(clean(String.raw`E'\'-- c' d -- e`)).toBe(String.raw`E'\'-- c' d  `);
  expect(clean("x$a$ -- c")).toBe("x$a$  ");
  expect(clean("$a$ -- c /* $a$ d")).toBe("$a$ -- c /* $a$ d");
  const once = clean(
    String.raw`add "x--" int, /* c */ drop y -- d` + "\n" + String.raw`, add E'\'' z`,
  );
  expect(clean(once)).toBe(once);
  expect(stripComments("a /* open")).toEqual({ text: "a  ", open: true });
  expect(stripComments("a 'open")).toEqual({ text: "a 'open", open: true });
  expect(stripComments('a "open')).toEqual({ text: 'a "open', open: true });
  expect(stripComments("a $q$ open")).toEqual({ text: "a $q$ open", open: true });
  expect(stripComments("a -- open")).toEqual({ text: "a  ", open: false });
});
