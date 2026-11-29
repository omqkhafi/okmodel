/**
 * The starter `okm init` writes, run end to end on a real database.
 *
 * The scripts and the printed next steps are run as written, with the okm bin
 * of this checkout in place of the package manager prefix. `db:plan` has no
 * name to forget, the next steps write the first migration before they plan
 * it, and `migrate plan` after `generate` prints the pending migration.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const cli = join(root, "src/tooling/cli.ts");
const PREFIX = "bun run --bun okm";

function run(
  cwd: string,
  command: string,
  url: string,
): { readonly code: number; readonly stdout: string; readonly stderr: string } {
  const args = command.startsWith(PREFIX) ? command.slice(PREFIX.length).trim().split(/\s+/) : [];
  if (args.length === 0 && command !== PREFIX) throw new Error(`not an okm script: ${command}`);
  const proc = spawnSync("bun", [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: url, NO_COLOR: "1" },
    timeout: 60_000,
  });
  return { code: proc.status ?? -1, stdout: proc.stdout, stderr: proc.stderr };
}

function pointAtSource(cwd: string): void {
  const files: readonly [string, readonly [string, string][]][] = [
    ["db/schema.ts", [['from "okmodel/pg"', join(root, "src/dialects/pg/index.ts")]]],
    ["okmodel.config.ts", [['from "okmodel/migrate"', join(root, "src/tooling/migrate/index.ts")]]],
  ];
  for (const [file, swaps] of files) {
    let text = readFileSync(join(cwd, file), "utf8");
    for (const [from, to] of swaps) text = text.replaceAll(from, `from ${JSON.stringify(to)}`);
    writeFileSync(join(cwd, file), text);
  }
}

postgresTest(
  gate,
  "the scripts and next steps init prints run in order on a fresh project",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-init-flow-"));
    try {
      cpSync(join(root, "tests/fixtures/init/bun"), cwd, { recursive: true });
      const init = spawnSync("bun", [cli, "init", "--yes"], { cwd, encoding: "utf8" });
      expect(init.status).toBe(0);
      const steps = init.stdout.trimEnd().split("\n").slice(-4);
      expect(steps).toEqual([
        `${PREFIX} check`,
        `${PREFIX} generate init`,
        `${PREFIX} migrate plan`,
        `${PREFIX} migrate apply`,
      ]);
      pointAtSource(cwd);
      const scripts = (
        JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
          scripts: Record<string, string>;
        }
      ).scripts;

      // Before the first migration is written, db:plan prints the create it would write.
      const early = run(cwd, scripts["db:plan"] ?? "", database.url);
      expect(early.code).toBe(0);
      expect(early.stdout).toContain("create table");

      for (const step of steps.slice(0, 2)) {
        const ran = run(cwd, step, database.url);
        expect(ran.stderr, step).not.toContain("error");
        expect(ran.code, step).toBe(0);
      }
      // The migration is written and not applied: the plan is that migration, not "no steps".
      const pending = run(cwd, scripts["db:plan"] ?? "", database.url);
      expect(pending.code).toBe(0);
      expect(pending.stdout).toContain("create table");
      expect(pending.stdout).not.toContain("-- no steps");
      const named = run(cwd, `${PREFIX} migrate plan init`, database.url);
      expect(named.stdout).toBe(pending.stdout.replace("-- name: plan", "-- name: init"));

      expect(run(cwd, steps[3] ?? "", database.url).code).toBe(0);
      expect(run(cwd, scripts["db:status"] ?? "", database.url).code).toBe(0);
      expect(run(cwd, scripts["db:check"] ?? "", database.url).code).toBe(0);
      const done = run(cwd, scripts["db:plan"] ?? "", database.url);
      expect(done.code).toBe(0);
      expect(done.stdout).toContain("-- no steps");

      // A later migration on a table that has rows: the plan is that file, with the row estimate.
      const sql = openPostgres(database.url);
      try {
        await sql.unsafe(
          `insert into users (id, email, "createdAt") select gen_random_uuid(), 'u' || g, now() from generate_series(1, 300) g`,
        );
        await sql.unsafe("analyze users");
      } finally {
        await sql.end({ timeout: 5 });
      }
      const schemaFile = join(cwd, "db/schema.ts");
      writeFileSync(
        schemaFile,
        readFileSync(schemaFile, "utf8").replace(
          "  createdAt: t.timestamptz(),",
          "  createdAt: t.timestamptz(),\n  nickname: t.text().nullable(),",
        ),
      );
      expect(run(cwd, `${PREFIX} generate add_nickname`, database.url).code).toBe(0);
      const later = run(cwd, scripts["db:plan"] ?? "", database.url);
      expect(later.code).toBe(0);
      expect(later.stdout).toContain('add column "nickname"');
      expect(later.stdout).toContain("-- lock: ACCESS EXCLUSIVE on users, about 300 rows");
      expect(later.stdout).not.toContain("-- no steps");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  180_000,
);
