/**
 * OKM1922 from the generated-column probes says "Nothing was changed." once, and counts in the
 * singular and the plural. The exclusion probe was fixed first; these are the other two.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { PROBE_LIMIT, refuseGeneratedProbe } from "../src/tooling/migrate/data-probe.js";
import { refuseCount } from "../src/tooling/migrate/generated-probe.js";

const SENTENCE = "Nothing was changed.";

function refusal(run: () => void): OkmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("expected OKM1922");
}

/** How many times the sentence is printed: the message, then the fix under it. */
function printed(error: OkmError): number {
  return `${error.message}\n${error.fix.summary}`.split(SENTENCE).length - 1;
}

const DETAIL = "the check on a virtual generated column";

test("a refusal says the sentence once and counts one row in the singular", () => {
  const one = refusal(() => refuseGeneratedProbe(1, DETAIL));
  expect(one.code).toBe("OKM1922");
  expect(one.message).toBe(`1 row would violate ${DETAIL}. ${SENTENCE}`);
  expect(printed(one)).toBe(1);
  const three = refusal(() => refuseGeneratedProbe(3, DETAIL));
  expect(three.message).toBe(`3 rows would violate ${DETAIL}. ${SENTENCE}`);
  expect(printed(three)).toBe(1);
});

test("a count the probe could not finish says the sentence once", () => {
  const unknown = refusal(() => refuseCount({ kind: "unknown" }, DETAIL));
  expect(unknown.code).toBe("OKM1922");
  expect(printed(unknown)).toBe(1);
  const least = refusal(() => refuseCount({ kind: "least" }, DETAIL));
  expect(least.message).toContain(`more than ${String(PROBE_LIMIT)} rows would violate`);
  expect(printed(least)).toBe(1);
  const exact = refusal(() => refuseCount({ kind: "exact", n: 1 }, DETAIL));
  expect(exact.message).toBe(`1 row would violate ${DETAIL}. ${SENTENCE}`);
  expect(printed(exact)).toBe(1);
});

test("a fix says what to do and does not repeat the sentence", () => {
  for (const error of [
    refusal(() => refuseGeneratedProbe(2, DETAIL)),
    refusal(() => refuseCount({ kind: "unknown" }, DETAIL)),
  ]) {
    expect(error.fix.summary).not.toContain(SENTENCE);
    expect(error.fix.summary.length).toBeGreaterThan(20);
  }
});
