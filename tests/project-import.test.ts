/**
 * A project file imports its neighbours the way a TypeScript project writes them.
 *
 * `./tables` and a directory with an `index.ts` resolve on Node as they do on Bun,
 * so `okm generate` loads the same schema on both. Each runtime runs the loader in
 * its own process.
 */

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { nodeSupportsConfigTypes } from "../src/tooling/node-version.js";

const root = repoRoot();
const loader = join(root, "src/tooling/migrate/project-import.ts");

/** A project whose schema file uses every form. */
function project(): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-import-"));
  mkdirSync(join(cwd, "lib"));
  writeFileSync(join(cwd, "tables.ts"), 'export const tables: string[] = ["notes"];\n');
  writeFileSync(join(cwd, "lib", "index.ts"), 'export const lib: string = "lib";\n');
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      'import { tables } from "./tables";',
      'import { lib } from "./lib";',
      "export const result: string = [tables.join(), lib].join();",
      "",
    ].join("\n"),
  );
  writeFileSync(join(cwd, "broken.ts"), 'import "./nothing";\nexport const result = 1;\n');
  return cwd;
}

/** Imports `file` with the loader in a fresh process of `runtime`. */
function load(runtime: "bun" | "node", file: string) {
  const script = [
    `const loader = await import(${JSON.stringify(loader)});`,
    `try { const ns = await loader.importProjectFile(${JSON.stringify(file)}); console.log("OK " + ns.result); }`,
    'catch (error) { console.log("ERR " + (error && error.code ? error.code : String(error))); }',
  ].join("\n");
  const command = runtime === "bun" ? process.execPath : "node";
  const args = runtime === "bun" ? ["-e", script] : ["--input-type=module", "-e", script];
  const proc = spawnSync(command, args, { encoding: "utf8" });
  return { status: proc.status, out: proc.stdout.trim(), err: proc.stderr };
}

const nodeVersion = spawnSync("node", ["--version"], { encoding: "utf8" });
const nodeReady = nodeVersion.status === 0 && nodeSupportsConfigTypes(nodeVersion.stdout.trim());

for (const runtime of ["bun", "node"] as const) {
  const run = runtime === "node" && !nodeReady ? test.skip : test;

  run(`${runtime} resolves an extensionless import and a directory import`, () => {
    const cwd = project();
    try {
      const result = load(runtime, join(cwd, "schema.ts"));
      expect(result.out, result.err).toBe("OK notes,lib");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  run(`${runtime} still fails an import that names no file`, () => {
    const cwd = project();
    try {
      const result = load(runtime, join(cwd, "broken.ts"));
      expect(result.out, result.err).toMatch(/^ERR /);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
