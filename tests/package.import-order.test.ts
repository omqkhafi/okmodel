/**
 * No public entry fills a module-level registry when it is imported.
 *
 * `bun ./scripts/registry-check.ts` is the same check on the real `dist/`. The
 * proofs below plant a registry write in a small copy and expect the check to
 * name it, and show that an entry that only exports a function is left alone.
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  bannedNameFindings,
  BANNED_NAMES,
  entryFiles,
  importOrderFindings,
} from "../scripts/registry-check.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
const built = existsSync(join(root, "dist"));
const CI = process.env.CI === "true" || process.env.CI === "1";
// A local run without `bun run build` skips. CI never does: the build job runs first.
const distTest = built || CI ? test : test.skip;

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function plant(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-registry-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** A package whose `schema()` reads a registry in `core.js`. Entry `good` only exports. */
const SMALL: Readonly<Record<string, string>> = {
  "dist/core.js":
    "export const registry = [];\nexport const add = (hook) => registry.push(hook);\n",
  "dist/dialects/pg/index.js": [
    'import { registry } from "../../core.js";',
    "export const t = { integer: () => ({ primaryKey: () => 1 }), text: () => 1 };",
    "export const table = (name, columns) => ({ name, columns });",
    "export const schema = () => ({ model: { notes: { name: 1 } }, hooks: [...registry] });",
    "",
  ].join("\n"),
  "dist/good/index.js": "export const feature = () => 1;\n",
  "dist/bad/index.js":
    'import { add } from "../core.js";\nadd(function hook() {});\nexport const x = 1;\n',
  "package.json": JSON.stringify({
    exports: {
      "./pg": { import: "./dist/dialects/pg/index.js" },
      "./good": { import: "./dist/good/index.js" },
      "./bad": { import: "./dist/bad/index.js" },
    },
  }),
};

distTest(
  "no public entry changes what schema() returns, in any import order",
  async () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(await importOrderFindings(root, join(root, "dist"), entryFiles(manifest))).toEqual([]);
  },
  60_000,
);

test("the removed helpers are named nowhere in the built package or in src", () => {
  expect(bannedNameFindings(root)).toEqual([]);
});

test("an entry that only exports a function passes the import-order check", async () => {
  const dir = plant(SMALL);
  const found = await importOrderFindings(root, join(dir, "dist"), ["good/index"]);
  expect(found).toEqual([]);
}, 60_000);

test("an entry that registers a hook on import is named, alone and in every order", async () => {
  const dir = plant(SMALL);
  const found = await importOrderFindings(root, join(dir, "dist"), ["good/index", "bad/index"]);
  expect(found.some((line) => line.includes("bad/index alone"))).toBe(true);
  expect(found.some((line) => line.includes("every entry in package order"))).toBe(true);
  expect(found.some((line) => line.includes("good/index alone"))).toBe(false);
}, 60_000);

test("a removed helper written back into src is named", () => {
  for (const name of BANNED_NAMES) {
    const dir = plant({ "src/runtime/x.ts": `export function ${name}() {}\n` });
    expect(bannedNameFindings(dir)).toEqual([expect.stringContaining(`names ${name}`)]);
  }
});

test("a build with the old registry is named (the build before 0.12 registered on import)", async () => {
  const dir = plant({
    ...SMALL,
    "dist/runtime/validate/index.js":
      'import { add } from "../../core.js";\nadd(function attachValidation() {});\n',
  });
  const found = await importOrderFindings(root, join(dir, "dist"), ["runtime/validate/index"]);
  expect(found).toHaveLength(3);
}, 60_000);
