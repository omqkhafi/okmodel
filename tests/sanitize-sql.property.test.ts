/**
 * `sanitizeSql` does not ship a literal.
 *
 * Fail-closed: every literal becomes `?`, or the whole text becomes the summary.
 * Quoted identifiers stay. The scanner is `sql-scan`, so an `E'...'` escape
 * and a dollar quote are literals, not text copied through. A numeric token,
 * including the PostgreSQL 16 forms, is one `?`.
 */

import { expect, test } from "bun:test";
import fc from "fast-check";

import { sanitizeSql } from "../src/runtime/observe-query.js";
import { numericForm, type NumericForm } from "./sanitize-numeric-forms.js";

const SUMMARY = "SUMMARY";
const SENTINEL = "okmLit";

/** Forms that used to leave digits or letters of the value in the text. */
const LEAKS: readonly (readonly [string, string])[] = [
  ["0x9876F", "?"],
  ["0o7654321", "?"],
  ["0b1011011101", "?"],
  ["1_234_567", "?"],
  ["0x_98_76", "?"],
  ["98765e3", "?"],
  ["123.456_789", "?"],
  ["1e+10", "?"],
  ["9.8765E-3", "?"],
  ["0xE+1", "?+?"],
  [".5", "?"],
  ["1.", "?"],
  ["1..2", "?..?"],
  ["0XFF", "?"],
  ["0O77", "?"],
  ["0B_101", "?"],
  ["0xE10", "?"],
  ["0b2", "?"],
  ["1from", "?"],
  ["1e+name", "?name"],
  ["1.col", "?"],
  ["1. col", "? col"],
];

test("sanitizeSql.literals", () => {
  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-z0-9]{1,12}$/),
      fc.constantFrom("quote", "escape", "dollar", "tag", "ident"),
      (body, kind) => {
        const secret = `${SENTINEL}${body}`;
        const literal =
          kind === "quote"
            ? `'${secret}'`
            : kind === "escape"
              ? `E'${secret}'`
              : kind === "dollar"
                ? `$$${secret}$$`
                : kind === "tag"
                  ? `$q$${secret}$q$`
                  : `"${secret}"`;
        const out = sanitizeSql(`select ${literal} from t`, SUMMARY);
        if (kind === "ident") {
          expect(out).toBe(`select "${secret}" from t`);
          return;
        }
        expect(out.includes(secret)).toBe(false);
        expect(out === SUMMARY || out.includes("?")).toBe(true);
      },
    ),
    { numRuns: 200 },
  );
});

test("every PostgreSQL numeric form is one placeholder", () => {
  for (const [literal, expected] of LEAKS) {
    expect(sanitizeSql(literal, SUMMARY)).toBe(expected);
  }
  expect(sanitizeSql("select t1.col", SUMMARY)).toBe("select t1.col");
  expect(sanitizeSql('select col_2, $1, "x1"', SUMMARY)).toBe('select col_2, $1, "x1"');
  expect(sanitizeSql("select 1 from t1", SUMMARY)).toBe("select ? from t1");
  expect(sanitizeSql('select t1, 0x9876F, col_2, $12, "x1"', SUMMARY)).toBe(
    'select t1, ?, col_2, $12, "x1"',
  );
  expect(sanitizeSql("select t1.5, col_2", SUMMARY)).toBe("select t1?, col_2");
});

test("sanitizeSql.numbers", () => {
  fc.assert(
    fc.property(
      numericForm,
      fc.constantFrom("t1", "col_2", "a1b2"),
      fc.stringMatching(/^\$[1-9][0-9]{0,2}$/),
      fc.constantFrom('"x1"', '"col_2"'),
      fc.stringMatching(/^[a-z0-9]{1,8}$/),
      fc.constantFrom("quote", "escape", "dollar"),
      (form, ident, placeholder, quoted, body, kind) => {
        const secret = `${SENTINEL}${body}`;
        const string =
          kind === "quote" ? `'${secret}'` : kind === "escape" ? `E'${secret}'` : `$q$${secret}$q$`;
        const sql = `select ${ident}, ${form.literal}, ${placeholder}, ${quoted}, ${string} from t`;
        const out = sanitizeSql(sql, SUMMARY);
        const expected = `select ${ident}, ?, ${placeholder}, ${quoted}, ? from t`;
        expect(out).toBe(expected);
        expect(out.includes(ident)).toBe(true);
        expect(out.includes(placeholder)).toBe(true);
        expect(out.includes(quoted)).toBe(true);
        expect(out.includes(secret)).toBe(false);
        expectValueGone(form, out, ["select", "from", ident, placeholder, quoted]);
      },
    ),
    { numRuns: 200 },
  );
});

/**
 * Digits and letters of the numeric value are absent once kept names are removed.
 *
 * @param form - The literal that was in the statement
 * @param output - Sanitised text
 * @param kept - Identifiers, placeholders, and words that are allowed to remain
 */
function expectValueGone(form: NumericForm, output: string, kept: readonly string[]): void {
  let rest = output;
  const pieces = [...kept].sort((left, right) => right.length - left.length);
  for (const piece of pieces) {
    const at = rest.indexOf(piece);
    expect(at).toBeGreaterThanOrEqual(0);
    rest = `${rest.slice(0, at)}${rest.slice(at + piece.length)}`;
  }
  for (const char of form.literal) {
    const code = char.charCodeAt(0);
    const alpha =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!alpha) continue;
    expect(rest.includes(char)).toBe(false);
  }
}

test("an escaped quote does not end an E-string early", () => {
  fc.assert(
    fc.property(fc.stringMatching(/^[a-z0-9]{1,8}$/), (body) => {
      const secret = `${SENTINEL}${body}`;
      const out = sanitizeSql(String.raw`select E'pre\'${secret}' from t`, SUMMARY);
      expect(out.includes(secret)).toBe(false);
      expect(out).toBe("select ? from t");
    }),
  );
});
