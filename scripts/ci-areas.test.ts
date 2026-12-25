/**
 * The area map: every file has a place, the core stays small, and a diff selects by subject.
 */

import { expect, test } from "bun:test";

import {
  AREAS,
  CORE_TESTS,
  areaProblems,
  handbookPages,
  matches,
  repoFiles,
  sourceFiles,
  testMatches,
} from "./ci-areas.js";
import { planReport } from "./ci-paths.js";
import { discoverTestFiles } from "./postgres-suite.js";
import { repoRoot } from "./root.js";

const root = repoRoot();
const tests = discoverTestFiles(root);
const files = repoFiles(root);

const selected = (path: string) => {
  const { rows } = planReport([path]);
  return {
    names: rows.map((row) => row.name),
    files: new Set(rows.flatMap((row) => row.files)),
    seconds: new Map(rows.map((row) => [row.name, row.seconds])),
  };
};

test("every test file and every source file has a place", () => {
  expect(areaProblems(tests, sourceFiles(root), handbookPages(root), files)).toEqual([]);
});

test("a new file with no place is a problem that says what to add", () => {
  const problems = areaProblems(
    [...tests, "tests/zzz-new.test.ts"],
    [...sourceFiles(root), "src/zzz/new.ts"],
    handbookPages(root),
    files,
  );
  expect(problems).toEqual([
    "tests/zzz-new.test.ts: in no area. Add it to the `tests` of the area it is about in scripts/ci-areas.ts.",
    "src/zzz/new.ts: no area owns it. Add it to the `owns` of an area in scripts/ci-areas.ts, or to HUBS when every area uses it.",
  ]);
});

test("one dead name in a list is a problem", () => {
  const problems = areaProblems(
    tests,
    sourceFiles(root),
    handbookPages(root),
    files.filter((file) => file !== "src/tooling/migrate/plan.ts"),
  );
  expect(problems).toEqual([
    "planner owns: src/tooling/migrate/plan.ts matches no file. Remove it from scripts/ci-areas.ts.",
  ]);
});

test("the core takes under a minute on one runner", () => {
  expect(selected("src/runtime/client.ts").seconds.get("core")).toBeLessThan(60);
});

test("recorded planner output is in the planner area", () => {
  const planner = AREAS.find((area) => area.name === "planner")!;
  expect(testMatches(planner.tests, "tests/composite-range-values.test.ts")).toBe(true);
  expect(matches(planner.owns, "src/tooling/migrate/plan.ts")).toBe(true);
});

test("a change selects the core, the areas that own it, and nothing else by folder", () => {
  const tenancy = selected("src/runtime/tenancy/composite.ts");
  expect(tenancy.names).toContain("core");
  expect(tenancy.names).toContain("tenancy");
  expect(tenancy.names).not.toContain("planner");
  const plan = selected("src/tooling/migrate/plan.ts");
  expect(plan.names).toContain("planner");
  expect(plan.names).not.toContain("tenancy");
  expect(plan.files).toContain("tests/composite-range-values.test.ts");
  for (const file of tests.filter((name) => testMatches(CORE_TESTS, name))) {
    expect(plan.files, file).toContain(file);
    expect(tenancy.files, file).toContain(file);
  }
});
