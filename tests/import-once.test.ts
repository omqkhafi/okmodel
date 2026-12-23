/**
 * `import-once` accepts the cached `import()` and refuses one that runs again.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";

import { checkImportOnce, importOnceProblems } from "../scripts/import-once.js";
import { repoRoot } from "../scripts/root.js";

/** The lines of `source` the check refuses. */
function refused(source: string): readonly number[] {
  return importOnceProblems(source, "m.ts").map((problem) => Number(problem.split(":")[1]));
}

test("the cached form, a type import, and a marked one-shot pass", () => {
  expect(
    refused(`let a: Promise<typeof import("./a.js")> | undefined;
export let b: Promise<void> | undefined;
export const load = () => (a ??= import("./a.js"));
export const run = () => (b ??= import("./b.js").then(() => undefined));
// import-once: allow a variable path
export const user = (path: string) => import(path);
export const cli = () => import("./c.js"); // import-once: allow one per run
`),
  ).toEqual([]);
});

test("a plain import().then fails with the line and the fix", () => {
  const problems = importOnceProblems(`\nimport("./a.js").then(() => 1);\n`, "src/m.ts");
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith("src/m.ts:2: uncached import()");
  expect(problems[0]).toContain('x ??= import("./m.js")');
});

test("await import() in a function fails", () => {
  expect(refused(`export async function f() {\n  await import("./a.js");\n}\n`)).toEqual([2]);
});

test("a cache that is not a module-level let fails", () => {
  expect(refused(`function f() {\n  let a;\n  return (a ??= import("./a.js"));\n}\n`)).toEqual([3]);
  expect(refused(`let a;\nconst f = (a) => (a ??= import("./a.js"));\n`)).toEqual([2]);
  expect(refused(`const o: { a?: unknown } = {};\no.a ??= import("./a.js");\n`)).toEqual([2]);
});

test("a marker needs a reason, and covers the next line only from a line of its own", () => {
  expect(refused(`// import-once: allow\nimport("./a.js");\n`)).toEqual([2]);
  expect(
    refused(`import("./a.js"); // import-once: allow one per run\nimport("./b.js");\n`),
  ).toEqual([2]);
});

test("the repository source passes", () => {
  expect(checkImportOnce(join(repoRoot(), "src"))).toEqual([]);
});
