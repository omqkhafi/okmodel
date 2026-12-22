/**
 * A temporary project that drives the CLI in process against one database.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";

const root = repoRoot();

/** One project. `schema` replaces `schema.ts`, `cli` returns stdout, `query` returns rows. */
export function migrateProject(url: string) {
  const cwd = mkdtempSync(join(tmpdir(), "okm-project-"));
  mkdirSync(join(cwd, "node_modules"), { recursive: true });
  symlinkSync(root, join(cwd, "node_modules", "okmodel"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      `export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)} });`,
      "",
    ].join("\n"),
  );
  // Each version gets its own file: the loader caches a module by path.
  let version = 0;
  return {
    cwd,
    schema(source: string): void {
      version += 1;
      writeFileSync(join(cwd, `schema${String(version)}.ts`), source);
      writeFileSync(
        join(cwd, "schema.ts"),
        `export { default } from "./schema${String(version)}.ts";\n`,
      );
    },
    async cli(...argv: string[]): Promise<string> {
      let out = "";
      await run(argv, {
        cwd,
        stdout: (text) => {
          out += text;
        },
      });
      return out;
    },
    async query(text: string): Promise<Record<string, unknown>[]> {
      const sql = openPostgres(url);
      try {
        return [...(await sql.unsafe(text))];
      } finally {
        await sql.end({ timeout: 5 });
      }
    },
    remove(): void {
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}
