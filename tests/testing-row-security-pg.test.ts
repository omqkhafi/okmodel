/**
 * `testing()` leaves the row-security flags `okm migrate apply` leaves, on a real server.
 *
 * Each variant in `row-security-fixtures.ts` is applied twice on two empty databases: once by the
 * CLI (`generate init`, `migrate apply`) and once by `testing()`. `relrowsecurity` and
 * `relforcerowsecurity` must match each other and the flags the fixture names. A second test
 * reads as a role without `BYPASSRLS` and proves a row a policy hides is not returned.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { open } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { testing } from "../src/tooling/testing/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import {
  programFor,
  ROW_SECURITY_VARIANTS,
  rowSecurityFlags,
  visibleTitles,
  type RowSecurityFlags,
} from "./row-security-fixtures.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const CLI_TIMEOUT_MS = 90_000;

/** The flags the server stores for `notes`, read on a pool of its own. */
async function flags(url: string): Promise<RowSecurityFlags> {
  const pool = open({ url, max: 1 });
  try {
    return await rowSecurityFlags(pool);
  } finally {
    await pool.close();
  }
}

/** Runs `okm <argv>` in `cwd` and returns what it printed. A non-zero exit throws. */
async function okm(cwd: string, argv: readonly string[]): Promise<string> {
  const script = [
    `import { OkmError } from ${JSON.stringify(join(root, "src/contracts/error.ts"))};`,
    `import { run } from ${JSON.stringify(join(root, "src/tooling/migrate/commands.ts"))};`,
    "const lines = [];",
    "try {",
    `  await run(${JSON.stringify(argv)}, { cwd: ${JSON.stringify(cwd)}, stdout: (text) => lines.push(text) });`,
    "  process.stdout.write(lines.join(''));",
    "} catch (error) {",
    "  process.stdout.write(lines.join(''));",
    "  process.stderr.write(error instanceof OkmError ? `error ${error.code}: ${error.message}\\n${error.fix.summary}\\n` : String(error));",
    "  process.exitCode = 1;",
    "}",
  ].join("\n");
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), CLI_TIMEOUT_MS);
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  clearTimeout(timer);
  if (code !== 0) throw new Error(`okm ${argv.join(" ")} failed:\n${stderr}${stdout}`);
  return stdout;
}

/** Writes the project files the CLI reads, and returns the schema module path. */
function writeProject(cwd: string, url: string, program: string): string {
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
  const path = join(cwd, "schema.ts");
  writeFileSync(path, program);
  return path;
}

for (const variant of ROW_SECURITY_VARIANTS) {
  postgresTest(
    gate,
    `testing() and okm migrate apply store the same row-security flags: ${variant.title}`,
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "okm-testing-rls-"));
      const applied = await createIsolatedDatabase();
      const harnessed = await createIsolatedDatabase();
      try {
        const path = writeProject(cwd, applied.url, programFor(variant));
        await okm(cwd, ["generate", "init"]);
        await okm(cwd, ["migrate", "apply"]);
        const real = await flags(applied.url);
        expect(real).toEqual(variant.expected);

        const loaded = (await import(path)) as { default: Parameters<typeof testing>[1]["schema"] };
        const harness = await testing(open({ url: harnessed.url }), { schema: loaded.default });
        try {
          expect(await flags(harnessed.url)).toEqual(real);
        } finally {
          await harness.close();
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await applied.close();
        await harnessed.close();
      }
    },
    180_000,
  );
}

postgresTest(
  gate,
  "a row a policy hides is invisible to a role without BYPASSRLS through testing()",
  async () => {
    const variant = ROW_SECURITY_VARIANTS.find(
      (item) => item.title === "policies without rlsTenancy",
    );
    if (variant === undefined) throw new OkmError("invalid", "The fixture variant is missing.");
    const cwd = mkdtempSync(join(tmpdir(), "okm-testing-rls-"));
    const database = await createIsolatedDatabase();
    try {
      const path = writeProject(cwd, database.url, programFor(variant));
      const loaded = (await import(path)) as { default: Parameters<typeof testing>[1]["schema"] };
      const pool = open({ url: database.url });
      const harness = await testing(pool, { schema: loaded.default });
      try {
        await pool.execute(
          "insert into notes (id, title, hidden) values (gen_random_uuid(), 'shown', false), (gen_random_uuid(), 'secret', true)",
        );
        expect(await visibleTitles(pool)).toEqual(["shown"]);
      } finally {
        await harness.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);
