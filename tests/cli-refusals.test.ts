/**
 * CLI refusals that need no database (F21b, F26).
 *
 * A project with no target says the comparison was skipped. A URL that is not
 * PostgreSQL is OKM1944. A `roles` config with no `migration` key is the same
 * OKM1910 on every command.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { okm } from "./cli-output-harness.js";

const root = repoRoot();
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(config: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-refusals-"));
  dirs.push(cwd);
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
      'export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey() })] });',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      `export default defineConfig({ schema: "./schema.ts", ${config} });`,
      "",
    ].join("\n"),
  );
  return cwd;
}

test("okm check with no target runs lint only and says the comparison was skipped", () => {
  const cwd = project("");
  const plain = okm(cwd, ["check"]);
  expect(plain.code).toBe(0);
  expect(plain.stdout).toContain("database comparison skipped: no target is configured");
  expect(plain.stdout.trimEnd().endsWith("ok")).toBe(true);
  const json = JSON.parse(okm(cwd, ["check", "--json"]).stdout) as {
    readonly ok: boolean;
    readonly data: { readonly status: string; readonly notice?: string };
  };
  expect(json.ok).toBe(true);
  expect(json.data.status).toBe("ok");
  expect(json.data.notice).toContain("database comparison skipped");
});

test("a mysql URL is OKM1944 and names the scheme, never connecting to 3306", () => {
  const cwd = project('database: "mysql://app:secret@127.0.0.1:3306/app"');
  for (const args of [["migrate", "status"], ["check"], ["doctor"]]) {
    const ran = okm(cwd, args);
    expect(ran.code, args.join(" ")).not.toBe(0);
    expect(ran.stderr).toContain("OKM1944");
    expect(ran.stderr).toContain("mysql://");
    expect(ran.stderr).not.toContain("secret");
    expect(ran.stderr).not.toContain("ECONNREFUSED");
  }
  const json = JSON.parse(okm(cwd, ["migrate", "status", "--json"]).stdout) as {
    readonly errors: readonly { readonly code: string }[];
  };
  expect(json.errors[0]?.code).toBe("OKM1944");
});

test("roles with no migration key is OKM1910 on every command", () => {
  const cwd = project(
    [
      'database: "postgres://okm:okm@127.0.0.1:1/okm",',
      'roles: { app: { name: "app_rw" }, reporting: { name: "app_ro" } } as never',
    ].join(" "),
  );
  for (const args of [
    ["roles", "status"],
    ["access", "tasks"],
    ["generate", "x"],
    ["roles", "apply", "--admin-env", "ADMIN"],
    ["roles", "set-password", "app", "--admin-env", "ADMIN"],
  ]) {
    const ran = okm(cwd, args);
    expect(ran.code, args.join(" ")).not.toBe(0);
    expect(ran.stderr, args.join(" ")).toContain("OKM1910");
    expect(ran.stderr).not.toContain("I did not expect this");
    expect(ran.stderr).not.toContain("reading 'env'");
  }
});
