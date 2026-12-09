/**
 * A refused registry entry is always OKM1860, and the exit map has no pattern rows.
 */

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { assertSupported } from "../src/tooling/capabilities/check.js";
import { exitCodeForCode } from "../src/tooling/cli/outcome.js";
import type { Registry } from "../src/tooling/capabilities/types.js";

const refused: Registry = {
  "type.jsonb": {
    support: "refused",
    proof: "proof:type.jsonb",
    since: "99",
    alternative: "Store the value as text.",
  },
};

test("a refused entry throws OKM1860 and links its page", () => {
  let caught: unknown;
  try {
    assertSupported(["type.jsonb"], refused, "postgres");
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OkmError);
  const error = caught as OkmError;
  expect(error.code).toBe("OKM1860");
  expect(error.message).toContain("type.jsonb");
  expect(error.fix.summary).toContain("https://okm.omqkhafi.dev/docs/reference/errors#okm1860");
});

test("OKM1860 exits 5 and no other OKM186x or OKM187x code is a refusal", () => {
  expect(exitCodeForCode("OKM1860")).toBe(5);
  expect(exitCodeForCode("OKM1861")).toBe(1);
  expect(exitCodeForCode("OKM1868")).toBe(1);
  expect(exitCodeForCode("OKM1879")).toBe(1);
  expect(exitCodeForCode("OKM1862")).toBe(4);
});
