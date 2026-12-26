/**
 * A scratch `okm` project for a test that drives the CLI: a `schema.ts` and an
 * `okmodel.config.ts` that import this repository's sources.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { runOkm } from "./okm-run.js";

/** The quoted import specifier of one file under `src`. */
export function source(path: string): string {
  return JSON.stringify(join(repoRoot(), "src", path));
}

/** A project that lives until {@link CliProject.remove}. */
export type CliProject = {
  readonly dir: string;
  /** Writes `schema.ts`. */
  write(schema: string): void;
  /** Runs `okm` and returns its text. Fails the test on any other exit code than 0. */
  ok(...args: readonly string[]): Promise<string>;
  /** Runs `okm` and returns its text. Fails the test when it exits 0. */
  fails(...args: readonly string[]): Promise<string>;
  remove(): void;
};

/**
 * @param url - Database of the config
 * @param schema - Text of `schema.ts`
 * @param config - More `defineConfig` entries, such as `roles: {...},`
 */
export function cliProject(url: string, schema: string, config = ""): CliProject {
  const dir = mkdtempSync(join(tmpdir(), "okm-cli-"));
  const write = (text: string): void => writeFileSync(join(dir, "schema.ts"), text);
  write(schema);
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${source("tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)}, ${config} });
`,
  );
  return {
    dir,
    write,
    async ok(...args) {
      const ran = await runOkm(dir, args);
      expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
      return ran.out;
    },
    async fails(...args) {
      const ran = await runOkm(dir, args);
      expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).not.toBe(0);
      return ran.out;
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
