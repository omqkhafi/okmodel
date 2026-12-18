/**
 * The runtime graph rejects a `node:` specifier that is not an exception.
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ADAPTER_ENTRIES,
  NODE_SPECIFIER_EXCEPTIONS,
  RUNTIME_ENTRIES,
  VALIDATE_ONLY_MODULES,
  nodeSpecifierProblems,
  nodeSpecifiersInGraph,
  reachedModuleProblems,
} from "./bundle-purity.js";
import { repoRoot } from "./root.js";

test("the runtime graph has no unexplained node: specifier", () => {
  expect(nodeSpecifierProblems(repoRoot())).toEqual([]);
});

test("the only node: exceptions are the driver sockets and createRequire", () => {
  expect([...NODE_SPECIFIER_EXCEPTIONS.keys()].sort()).toEqual([
    "adapters/pg/nodepostgres.ts",
    "adapters/pg/postgresjs.ts",
    "dialects/pg/catalog-require.js",
  ]);
  expect(NODE_SPECIFIER_EXCEPTIONS.has("runtime/watch.ts")).toBe(false);
  expect(NODE_SPECIFIER_EXCEPTIONS.get("adapters/pg/postgresjs.ts")?.has("node:net")).toBe(true);
  expect(NODE_SPECIFIER_EXCEPTIONS.get("adapters/pg/nodepostgres.ts")?.has("node:net")).toBe(true);
  expect(NODE_SPECIFIER_EXCEPTIONS.get("dialects/pg/catalog-require.js")?.has("node:module")).toBe(
    true,
  );
});

test("a dynamic node: import in a reached runtime file fails", () => {
  const root = mkdtempSync(join(tmpdir(), "okm-node-spec-"));
  try {
    mkdirSync(join(root, "src/runtime"), { recursive: true });
    writeFileSync(
      join(root, "src/runtime/entry.ts"),
      `export async function load(): Promise<unknown> {\n  return import("node:async_hooks");\n}\n`,
    );
    const problems = nodeSpecifiersInGraph(root, ["src/runtime/entry.ts"]);
    expect(problems).toEqual(["bundle-purity: src/runtime/entry.ts imports node:async_hooks"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("okmodel/pg and every driver graph stay free of the validate-only module", () => {
  const entries = [...RUNTIME_ENTRIES, ...ADAPTER_ENTRIES.map((spec) => spec.entry)];
  expect(reachedModuleProblems(repoRoot(), entries, VALIDATE_ONLY_MODULES)).toEqual([]);
  expect(VALIDATE_ONLY_MODULES).toEqual(["src/runtime/validate/tables.ts"]);
});

test("an entry that imports a validate-only module, directly or lazily, fails", () => {
  const root = mkdtempSync(join(tmpdir(), "okm-reached-"));
  try {
    mkdirSync(join(root, "src/runtime/validate"), { recursive: true });
    writeFileSync(join(root, "src/runtime/validate/tables.ts"), "export const x = 1;\n");
    writeFileSync(
      join(root, "src/runtime/mid.ts"),
      'export const load = () => import("./validate/tables.js");\n',
    );
    writeFileSync(join(root, "src/runtime/entry.ts"), 'import "./mid.js";\n');
    expect(
      reachedModuleProblems(root, ["src/runtime/entry.ts"], ["src/runtime/validate/tables.ts"]),
    ).toEqual([
      "bundle-purity: src/runtime/entry.ts reaches src/runtime/validate/tables.ts, which only okmodel/validate loads",
    ]);
    expect(reachedModuleProblems(root, ["src/runtime/mid.ts"], ["src/other.ts"])).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
