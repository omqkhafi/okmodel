/**
 * One CLI vocabulary: the new flags parse, and each renamed form is OKM1895
 * with a fix that names the new one.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { parseCli } from "../src/tooling/cli/parse.js";
import { baseline, plan } from "../src/tooling/migrate/api.js";
import { checkConfig } from "../src/tooling/migrate/config-check.js";
import { ensureHead, provision } from "../src/tooling/migrate/index.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const never = (value: unknown): never => value as never;

function refused(argv: readonly string[]): OkmError {
  try {
    parseCli(argv);
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error(`${argv.join(" ")} was accepted`);
}

test("renamed flags are OKM1895 and the fix names the new form", () => {
  const rows: readonly (readonly [argv: readonly string[], fix: string])[] = [
    [["migrate", "resolve", "0001_init:0", "--accept-unverified"], "Use --allow-unverified."],
    [["migrate", "resolve", "0001_init:0", "--applied"], "okm migrate resolve <step> applied"],
    [["migrate", "resolve", "0001_init:0", "--retry"], "okm migrate resolve <step> retry"],
    [["roles", "apply", "--accept-weak-password"], "Use --allow-weak-password."],
    [["roles", "set-password", "app", "--accept-weak-password"], "Use --allow-weak-password."],
    [["generate", "--allow", "OKM1511=because the table is empty"], 'Use --ack <CODE>="<reason>".'],
    [["raw", "sync", "--check"], "Use --dry-run."],
    [["pull", "--schema", "app"], "Use --namespace <name>."],
    [["migrate", "apply", "--plan", "fleet.plan.json"], "Use --plan-file"],
    [["migrate", "apply", "--fleet", "--only", "acme"], "Use --target <name>"],
    [["migrate", "check"], "Use okm migrate verify."],
    [["ext", "check"], "Use okm ext verify."],
    [["agents", "update", "--protected", "yes"], "Pass --protected"],
    [["agents", "update", "--protected=no"], "Pass --protected"],
  ];
  for (const [argv, fix] of rows) {
    const error = refused(argv);
    expect(error.code).toBe("OKM1895");
    expect(error.fix.summary).toContain(fix);
  }
});

test("the new forms parse, and -n is dry-run only where that flag exists", () => {
  expect(parseCli(["raw", "sync", "--dry-run"]).dryRun).toBe(true);
  expect(parseCli(["raw", "sync", "-n"]).dryRun).toBe(true);
  expect(parseCli(["push", "-n"]).dryRun).toBe(true);
  expect(parseCli(["push", "-n"]).version).toBe(false);
  expect(parseCli(["migrate", "verify"]).command).toBe("migrate verify");
  expect(parseCli(["ext", "verify"]).command).toBe("ext verify");
  expect(parseCli(["pull", "--namespace", "app"]).schemas).toEqual(["app"]);
  const resolved = parseCli(["migrate", "resolve", "0001_init:0", "applied", "--allow-unverified"]);
  expect(resolved.operands).toEqual(["0001_init:0", "applied"]);
  expect(resolved.allowUnverified).toBe(true);
  expect(parseCli(["agents", "update", "--protected"]).protectedFlag).toBe(true);
  expect(parseCli(["agents", "update"]).protectedFlag).toBe(false);
  expect(parseCli(["migrate", "apply", "--plan-hash", "abc"]).planHash).toBe("abc");
  const fleet = parseCli([
    "migrate",
    "apply",
    "--fleet",
    "--plan-file",
    "fleet.plan.json",
    "--target",
    "acme",
    "--target",
    "beta",
  ]);
  expect(fleet.planFile).toBe("fleet.plan.json");
  expect(fleet.only).toEqual(["acme", "beta"]);
  expect(parseCli(["check", "--lint-only"]).lintOnly).toBe(true);
  expect(parseCli(["roles", "apply", "--allow-weak-password"]).allowWeakPassword).toBe(true);
  expect(parseCli(["generate", "--ack", "OKM1511=because the table is empty"]).allows).toEqual([
    "OKM1511=because the table is empty",
  ]);
  expect(refused(["check", "-n"]).code).toBe("OKM1895");
});

test("a plan name that is not a name, and the old positional migrate calls, are OKM1120", async () => {
  const named = await rejection(plan("bad name!"));
  expect(named.code).toBe("OKM1120");
  expect(named.fix.summary).toContain('plan("add_users"');
  const object = await rejection(plan(never({ target: "default" })));
  expect(object.code).toBe("OKM1120");
  expect(object.fix.summary).toContain("target");
  const baselined = await rejection(baseline(never("prod")));
  expect(baselined.code).toBe("OKM1120");
  expect(baselined.fix.summary).toContain('baseline({ target: "prod", cwd');
  const oldProject = await rejection(baseline(never({ project: "." })));
  expect(oldProject.code).toBe("OKM1120");
  expect(oldProject.message).toContain("Did you mean `cwd`");
  const provisioned = await rejection(provision(never("prod")));
  expect(provisioned.code).toBe("OKM1120");
  expect(provisioned.fix.summary).toContain('provision({ target: "prod", cwd');
  const oldProvision = await rejection(provision(never({ project: "." })));
  expect(oldProvision.message).toContain("Did you mean `cwd`");
  const head = await rejection(ensureHead(never("postgres://localhost/db")));
  expect(head.code).toBe("OKM1120");
  expect(head.fix.summary).toContain("ensureHead({ url })");
});

test("a fleet target list and maxFailures all are OKM1120", () => {
  const listed = rejectionSync(() =>
    checkConfig({ fleet: { targets: [{ name: "acme", url: "postgres://x" }] } }),
  );
  expect(listed.code).toBe("OKM1120");
  expect(listed.fix.summary).toContain("acme");
  const all = rejectionSync(() =>
    checkConfig({
      fleet: { targets: { acme: { url: "postgres://x" } }, maxFailures: "all" },
    }),
  );
  expect(all.code).toBe("OKM1120");
  expect(all.fix.summary).toContain("MaxFailures.all");
});

test("okm check with no target or several targets is OKM1853, and --lint-only does not connect", async () => {
  const root = repoRoot();
  const cwd = mkdtempSync(join(tmpdir(), "okm-check-vocab-"));
  try {
    writeFileSync(
      join(cwd, "schema.ts"),
      [
        `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
        'export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey() })] });',
        "",
      ].join("\n"),
    );
    const config = (body: string): void => {
      writeFileSync(
        join(cwd, "okmodel.config.ts"),
        [
          `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
          `export default defineConfig({ schema: "./schema.ts", ${body} });`,
          "",
        ].join("\n"),
      );
    };
    config("");
    const none = await okm(cwd, ["check"]);
    expect(none.code).not.toBe(0);
    expect(none.stderr).toContain("OKM1853");
    expect(none.stderr).toContain("DATABASE_URL");
    const lint = await okm(cwd, ["check", "--lint-only"]);
    expect(lint.code).toBe(0);
    expect(lint.stdout).toContain("ok (lint only)");
    config(
      'targets: { a: { url: "postgres://127.0.0.1:1/a" }, b: { url: "postgres://127.0.0.1:1/b" } }',
    );
    const many = await okm(cwd, ["check"]);
    expect(many.code).not.toBe(0);
    expect(many.stderr).toContain("OKM1853");
    expect(many.stderr).toContain("--target");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an init enum value is OKM1120 and lists the accepted set", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "okm-init-enum-"));
  try {
    const ran = await okm(cwd, ["init", "--dialect", "mysql", "--yes"]);
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("OKM1120");
    expect(ran.stderr).toContain("postgres");
    expect(ran.stderr).not.toContain("error invalid:");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

async function rejection(call: Promise<unknown>): Promise<OkmError> {
  try {
    await call;
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("the call was accepted");
}

function rejectionSync(call: () => unknown): OkmError {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(OkmError);
    return error as OkmError;
  }
  throw new Error("the call was accepted");
}
