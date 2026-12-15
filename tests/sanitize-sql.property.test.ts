/**
 * `sanitizeSql` does not ship a literal.
 *
 * Fail-closed: every literal becomes `?`, or the whole text becomes the summary.
 * Quoted identifiers stay. The scanner is `sql-scan`, so an `E'...'` escape
 * and a dollar quote are literals, not text copied through.
 */

import { expect, test } from "bun:test";
import fc from "fast-check";

import { sanitizeSql } from "../src/runtime/observe-query.js";

const SUMMARY = "SUMMARY";
const SENTINEL = "okmLit";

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
