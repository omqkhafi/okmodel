/**
 * A flag a command accepts is read. A flag it does not accept is unknown.
 *
 * The handbook table is the command spec. `call`, `access`, `roles status`,
 * and `generate` take `--target`. A protected target on `call` needs
 * `--allow-protected`.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { repoRoot } from "../scripts/root.js";
import {
  CLI_FLAG_TABLE_BEGIN,
  CLI_FLAG_TABLE_END,
  renderCliFlagTable,
} from "../src/tooling/cli/spec.js";
import { parseCli } from "../src/tooling/cli/parse.js";
import { run } from "../src/tooling/migrate/commands.js";

const root = repoRoot();
const dead = "postgres://okm:okm@127.0.0.1:1/okm";

test("the handbook flag table is the command spec", () => {
  const page = readFileSync(join(root, "site/content/docs/reference/cli/index.mdx"), "utf8");
  const start = page.indexOf(CLI_FLAG_TABLE_BEGIN);
  const end = page.indexOf(CLI_FLAG_TABLE_END);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = page.slice(start + CLI_FLAG_TABLE_BEGIN.length, end).trim();
  expect(body).toBe(renderCliFlagTable().trim());
});

test("a command that does not read a flag refuses it", () => {
  expect(code(["check", "--lock-timeout", "5s"])).toBe("OKM1895");
  expect(code(["check", "--statement-timeout", "5s"])).toBe("OKM1895");
  expect(code(["migrate", "plan", "--allow-protected"])).toBe("OKM1895");
  expect(code(["migrate", "verify", "--allow-protected"])).toBe("OKM1895");
  expect(code(["pull", "--allow-protected"])).toBe("OKM1895");
  expect(code(["protect", "list", "--config", "/nonexistent.ts"])).toBe("OKM1895");
  expect(code(["agents", "status", "--config", "/nonexistent.ts"])).toBe("OKM1895");
  expect(code(["schema", "push", "--config", "/nonexistent.ts"])).toBe("OKM1895");
  expect(code(["init", "--config", "/nonexistent.ts"])).toBe("OKM1895");
});

test("migrate apply keeps the contract-order flag apart from protection", () => {
  const parsed = parseCli(["migrate", "apply", "--fleet", "--allow-contract-gap"]);
  expect(parsed.allowContractGap).toBe(true);
  expect(parsed.allowProtected).toBe(false);
  expect(code(["migrate", "verify", "--allow-contract-gap"])).toBe("OKM1895");
  expect(code(["push", "--allow-contract-gap"])).toBe("OKM1895");
});

test("migrate verify reads the timeout flags", () => {
  const parsed = parseCli([
    "migrate",
    "verify",
    "--lock-timeout",
    "5s",
    "--statement-timeout",
    "1s",
  ]);
  expect(parsed.lockTimeoutMs).toBe(5_000);
  expect(parsed.statementTimeoutMs).toBe(1_000);
});

test("call, access, roles status, and generate take --target", async () => {
  const cwd = writeProject();
  try {
    expect(await runCode(["call", "seed_demo"], cwd)).toBe("OKM1853");
    expect(await runCode(["call", "seed_demo", "--target", "staging"], cwd)).toBe("OKM1850");
    expect(await runCode(["access", "app_read"], cwd)).toBe("OKM1853");
    expect(await runCode(["roles", "status"], cwd)).toBe("OKM1853");
    expect(await runCode(["generate", "init"], cwd)).not.toBe("OKM1853");
    expect(await runCode(["generate", "init", "--fill", "notes.title=1"], cwd)).toBe("OKM1853");
    expect(await runCode(["doctor", "OKM1120", "--config", "/nonexistent.ts"], cwd)).toBe(
      "OKM1895",
    );
    const called = await runCode(
      ["call", "seed_demo", "--target", "staging", "--allow-protected"],
      cwd,
    );
    expect(called).not.toBe("OKM1850");
    expect(called).not.toBe("OKM1895");
    const access = await runCode(["access", "app_read", "--target", "local"], cwd);
    expect(access).not.toBe("OKM1853");
    expect(access).not.toBe("OKM1895");
    const roles = await runCode(["roles", "status", "--target", "local"], cwd);
    expect(roles).not.toBe("OKM1853");
    expect(roles).not.toBe("OKM1895");
    const generated = await runCode(["generate", "init", "--target", "local"], cwd);
    expect(generated).not.toBe("OKM1853");
    expect(generated).not.toBe("OKM1895");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function code(argv: readonly string[]): string {
  try {
    parseCli(argv);
  } catch (error) {
    if (error instanceof OkmError) return error.code;
    throw error;
  }
  return "";
}

async function runCode(argv: readonly string[], cwd: string): Promise<string> {
  try {
    await run(argv, { cwd, stdout: () => undefined });
  } catch (error) {
    if (error instanceof OkmError) return error.code;
    return "driver";
  }
  return "";
}

function writeProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-flags-"));
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "schema.ts"),
    `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("notes", { id: t.id({ supplied: true }), title: t.text() })] });\n`,
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      "  targets: {",
      `    local: { url: ${JSON.stringify(dead)} },`,
      `    staging: { url: ${JSON.stringify(dead)}, protected: true },`,
      "  },",
      "});",
      "",
    ].join("\n"),
  );
  return cwd;
}
