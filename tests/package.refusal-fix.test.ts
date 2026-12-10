/**
 * An OKM1120 refusal always says what to pass instead (decision:every-option-object-refuses-what-it-does-not-take).
 *
 * The scan reads the source: a throw site with no fix, and the generic default sentences, fail.
 */

import { expect, test } from "bun:test";

import { refusalFixProblems, sourceProblems } from "../scripts/refusal-fix.js";
import { repoRoot } from "../scripts/root.js";

test("every OKM1120 throw site in src has a fix of its own", () => {
  expect(refusalFixProblems(repoRoot())).toEqual([]);
});

test("a throw site without a fix fails the scan", () => {
  const bare = [
    'throw new OkmError("OKM1120", "Not a limit.");',
    'throw new OkmError("OKM1120", "Not a limit.", { kind: "invalid" });',
    'fail("OKM1120", "Not a limit.");',
    'localFail("OKM1120", "Not a limit.", "Pass a limit.");',
  ];
  for (const line of bare) {
    expect(sourceProblems("src/runtime/x.ts", line)).toHaveLength(1);
  }
});

test("a throw site with a fix, or through a shared helper, passes the scan", () => {
  const fine = [
    'throw new OkmError("OKM1120", "Not a limit.", { fix: { summary: "Pass limit: 50." } });',
    'fail("OKM1120", "Not a limit.", "Pass limit: 50.");',
    'invalidOption("Not a limit.", "Pass limit: 50.");',
    'refuseValue("find()", "the option `limit`", value, "Pass limit: 50.");',
    'if (error.code === "OKM1120") return;',
  ];
  for (const line of fine) {
    expect(sourceProblems("src/runtime/x.ts", line)).toEqual([]);
  }
});

test("the generic default sentences fail the scan outside the error type", () => {
  const text = 'const fix = "Pass the value the message says this call takes.";';
  expect(sourceProblems("src/runtime/x.ts", text)).toHaveLength(1);
  expect(sourceProblems("src/contracts/error.ts", text)).toEqual([]);
});

test("a throw site with a multi-line call and a nested fix is read as one call", () => {
  const text = [
    "throw new OkmError(",
    '  "OKM1120",',
    "  `Table ${name} does not accept (a, b).`,",
    "  { fix: { summary: `Use ${next}.`, suggestion: next } },",
    ");",
  ].join("\n");
  expect(sourceProblems("src/dialects/pg/x.ts", text)).toEqual([]);
});
