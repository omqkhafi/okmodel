/**
 * A step that fails on the data or on the clock, on a real database.
 *
 * The advice says what to do about it, and `okm_steps.error_code` keeps the
 * kind the server error maps to, not `invalid`.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./cli-output-harness.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

function notes(title: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("notes", { id: t.integer().primaryKey(), title: ${title} })] });\n`;
}

async function query<T extends object>(url: string, text: string): Promise<T[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<T[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "a step that fails on existing rows says to repair them, and the journal keeps the kind",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-step-data-"));
    try {
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
      );
      writeFileSync(join(dir, "schema.ts"), notes("t.text()"));
      expect(okm(dir, ["generate", "init"], ENV).code).toBe(0);
      expect(okm(dir, ["migrate", "apply"], ENV).code).toBe(0);
      await query(database.url, "insert into notes (id, title) values (1, 'a'), (2, 'a')");
      writeFileSync(join(dir, "schema.ts"), notes("t.text().unique()"));
      const generated = okm(
        dir,
        ["generate", "unique_title", "--allow", "OKM1528=checked by hand"],
        ENV,
      );
      expect(generated.code).toBe(0);

      const applied = okm(dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("failed at step");
      expect(applied.stderr).toContain("Repair the rows, then run apply again.");
      expect(applied.stderr).not.toContain("Fix the step");
      const steps = await query<{ state: string; error_code: string }>(
        database.url,
        "select state, error_code from okm_steps",
      );
      expect(steps).toEqual([{ state: "failed", error_code: "unique" }]);

      await query(database.url, "update notes set title = 'b' where id = 2");
      expect(okm(dir, ["migrate", "apply"], ENV).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a statement timeout says to raise the timeout or shorten the work",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-step-time-"));
    try {
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
      );
      writeFileSync(join(dir, "schema.ts"), notes("t.text()"));
      expect(okm(dir, ["generate", "init"], ENV).code).toBe(0);
      expect(okm(dir, ["migrate", "apply"], ENV).code).toBe(0);
      await query(
        database.url,
        "insert into notes (id, title) select g, md5(g::text) from generate_series(1, 400000) as g",
      );
      writeFileSync(join(dir, "schema.ts"), notes("t.text().unique()"));
      expect(
        okm(dir, ["generate", "unique_title", "--allow", "OKM1528=checked by hand"], ENV).code,
      ).toBe(0);

      const applied = okm(dir, ["migrate", "apply", "--statement-timeout", "1ms"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("--statement-timeout");
      expect(applied.stderr).toContain("timeouts.statement");
      expect(applied.stderr).toContain("shorten the work");
      const steps = await query<{ error_code: string }>(
        database.url,
        "select error_code from okm_steps",
      );
      expect(steps.map((row) => row.error_code)).toEqual(["timeout"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);
