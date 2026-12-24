/**
 * Two migration files generated from the same parent, on a real database.
 *
 * Branch A applied `0002_a_avatar`. Branch B brought `0002_b_locale`, written
 * from the same parent, by a merge. Apply, generate, `migrate verify`, and
 * doctor all name the file to delete. After the delete, generate writes the
 * missing column on top of A and everything applies.
 */

import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

function users(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("users", { id: t.integer().primaryKey(), name: t.text()${extra} })] });\n`;
}

async function columns(url: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ column_name: string }[]>(
      "select column_name from information_schema.columns where table_name = 'users' order by 1",
    );
    return rows.map((row) => row.column_name);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "two migration files from one parent are refused by apply, generate, check, and doctor",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-siblings-"));
    const branch = mkdtempSync(join(tmpdir(), "okm-siblings-b-"));
    try {
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
      );
      writeFileSync(join(dir, "schema.ts"), users(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);

      writeFileSync(join(dir, "schema.ts"), users(", locale: t.text().nullable()"));
      expect((await okm(dir, ["generate", "b_locale"], ENV)).code).toBe(0);
      for (const file of readdirSync(join(dir, "migrations"))) {
        if (file.startsWith("0002_b_locale")) {
          cpSync(join(dir, "migrations", file), join(branch, file));
          rmSync(join(dir, "migrations", file));
        }
      }
      writeFileSync(join(dir, "schema.ts"), users(", avatar: t.text().nullable()"));
      expect((await okm(dir, ["generate", "a_avatar"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);

      for (const file of readdirSync(branch))
        cpSync(join(branch, file), join(dir, "migrations", file));
      writeFileSync(
        join(dir, "schema.ts"),
        users(", avatar: t.text().nullable(), locale: t.text().nullable()"),
      );

      const applied = await okm(dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("OKM1548");
      expect(applied.stderr).toContain(
        "0002_a_avatar and 0002_b_locale were generated from the same parent",
      );
      expect(applied.stderr).toContain("Delete 0002_b_locale.sql and 0002_b_locale.catalog.json");
      expect(await columns(database.url)).toEqual(["avatar", "id", "name"]);

      const generated = await okm(dir, ["generate", "fix"], ENV);
      expect(generated.code).toBe(1);
      expect(generated.stderr).toContain("OKM1548");
      expect(existsSync(join(dir, "migrations", "0003_fix.sql"))).toBe(false);

      const checked = await okm(dir, ["migrate", "verify"], ENV);
      expect(checked.code).toBe(1);
      expect(checked.stderr).toContain("OKM1548");
      expect(checked.stderr).toContain("Delete 0002_b_locale.sql");

      const doctor = await okm(dir, ["doctor"], ENV);
      expect(doctor.stdout).toContain("OKM1548 0002_a_avatar and 0002_b_locale");

      rmSync(join(dir, "migrations", "0002_b_locale.sql"));
      rmSync(join(dir, "migrations", "0002_b_locale.catalog.json"));
      expect((await okm(dir, ["generate", "fix"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      expect(await columns(database.url)).toEqual(["avatar", "id", "locale", "name"]);
      expect((await okm(dir, ["migrate", "verify"], ENV)).code).toBe(0);
      expect((await okm(dir, ["check"], ENV)).code).toBe(0);
      expect((await okm(dir, ["doctor"], ENV)).stdout).not.toContain("OKM1548");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(branch, { recursive: true, force: true });
      await database.close();
    }
  },
  240_000,
);
