/**
 * The Postgres files a pull request runs: the ones its diff can reach.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { selectionSummary, selectPostgresFiles } from "./ci-postgres-select.js";
import { repoRoot } from "./root.js";

/** A small repository: one gate, and one test per way of reaching a file. */
const FILES: Readonly<Record<string, string>> = {
  "package.json": JSON.stringify({
    exports: { "./pg": { import: "./dist/dialects/pg/index.js" } },
  }),
  "packages/harness/src/gate.ts": `export const on = process.env.REQUIRE_${"DOCKER"} === "1";`,
  "src/runtime/client.ts": 'export * from "./deep.js";',
  "src/runtime/deep.ts": "export const deep = 1;",
  "src/runtime/unused.ts": "export const unused = 1;",
  "src/runtime/table.sql": "select 1;",
  "src/tooling/cli.ts": 'export const notes = "src/runtime/unused.ts";',
  "src/dialects/pg/index.ts": "export const pg = 1;",
  "docs/roles.md": "# Roles",
  "site/content/docs/a.mdx": "# A",
  "tests/import-pg.test.ts": `
    import { on } from "../packages/harness/src/gate.js";
    import { deep } from "../src/runtime/client.js";`,
  "tests/spawn-pg.test.ts": `
    import { on } from "../packages/harness/src/gate.js";
    // A comment naming "docs/roles.md" reads nothing.
    Bun.spawn(["bun", join(root, "src/tooling/cli.ts")]);`,
  "tests/page-pg.test.ts": `
    import { on } from "../packages/harness/src/gate.js";
    const pages = join(root, "site", "content", "docs");
    const roles = join(root, "docs/roles.md");`,
  "tests/generated-pg.test.ts": `
    import { on } from "../packages/harness/src/gate.js";
    const config = 'import { pg } from "okmodel/pg";';
    await import(join(cwd, "schema.ts"));`,
  "tests/worker-pg.test.ts": `
    import { on } from "../packages/harness/src/gate.js";
    new Worker(join(import.meta.dir, "a.worker.ts"));`,
  "tests/a.worker.ts": 'import { deep } from "../src/runtime/deep.js";',
  "tests/opaque-pg.test.ts": `
    import { on } from "../packages/harness/src/gate.js";
    await import(process.env.TARGET);`,
  "tests/quickstart.test.ts": 'import { on } from "../packages/harness/src/gate.js";',
  "tests/plain.test.ts": 'import { deep } from "../src/runtime/deep.js";',
};

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "okm-select-"));
  for (const [path, body] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Selected files without `tests/` and the suffix. `opaque` is selected by every diff. */
const selected = (...changed: readonly string[]): readonly string[] =>
  selectPostgresFiles(root, changed).files.map((file) =>
    file.replace(/^tests\/|(?:-pg)?\.test\.ts$/g, ""),
  );

test("a changed test file runs, and a test no diff reaches does not", () => {
  expect(selected("tests/import-pg.test.ts")).toEqual(["import", "opaque"]);
});

test("a changed src file runs what imports it, names it, or spawns a worker that does", () => {
  expect(selected("src/runtime/deep.ts")).toEqual(["import", "opaque", "quickstart", "worker"]);
  expect(selected("src/tooling/cli.ts")).toEqual(["opaque", "quickstart", "spawn"]);
});

test("a src file nothing reaches runs only what needs dist and what cannot be followed", () => {
  // `cli.ts` names it in a string, which in product code is not a dependency.
  expect(selected("src/runtime/unused.ts")).toEqual(["opaque", "quickstart"]);
});

test("a page a test reads runs that test, and a comment naming it does not", () => {
  expect(selected("docs/roles.md")).toEqual(["opaque", "page"]);
  expect(selected("site/content/docs/a.mdx")).toEqual(["opaque", "page"]);
});

test("a generated config that imports the package reaches its source entry", () => {
  expect(selected("src/dialects/pg/index.ts")).toEqual(["generated", "opaque", "quickstart"]);
});

test("what the graph cannot follow runs everything, and says why", () => {
  const total = selectPostgresFiles(root, []).total;
  for (const [path, why] of [
    ["packages/harness/src/gate.ts", "test harness"],
    ["package.json", "dependencies"],
    ["src/runtime/gone.ts", "removed or renamed"],
    ["src/runtime/table.sql", "not a module"],
  ] as const) {
    const selection = selectPostgresFiles(root, ["docs/roles.md", path]);
    expect(selection.files.length, path).toBe(total);
    expect(selection.full, path).toContain(why);
    expect(selectionSummary(selection)).toContain(`all ${String(total)} files, because ${path}`);
  }
  expect(selectPostgresFiles(root, ["tests/gone-pg.test.ts"]).full).toBeUndefined();
});

test("a diff that reaches nothing selects nothing", () => {
  rmSync(join(root, "tests/opaque-pg.test.ts"));
  rmSync(join(root, "tests/quickstart.test.ts"));
  const selection = selectPostgresFiles(root, ["LICENSE"]);
  expect(selection.files).toEqual([]);
  expect(selectionSummary(selection)).toBe(
    `Postgres suite: 0 of ${String(selection.total)} files; the other ${String(selection.total)} reach no changed file.`,
  );
});

test("a change to the Bun adapter runs the named-collision test (#933)", () => {
  const files = selectPostgresFiles(repoRoot(), ["src/adapters/pg/bunsql-named.ts"]).files;
  expect(files).toContain("tests/named-collision-pg.test.ts");
  expect(files).toContain("tests/bunsql-named-pg.test.ts");
});
