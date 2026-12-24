/**
 * `okm driver test` on a database that already holds okmodel tables (F01).
 *
 * The cases drop only the tables they created, and a target that carries
 * migration history is refused before any case runs.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();

async function inventory(url: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const tables = await sql.unsafe<{ name: string }[]>(
      "select tablename as name from pg_tables where schemaname = 'public' order by 1",
    );
    const lines: string[] = [];
    for (const { name } of tables) {
      const rows = await sql.unsafe(`select * from ${name} order by 1`);
      lines.push(`${name} ${JSON.stringify(rows)}`);
    }
    return lines.join("\n");
  } finally {
    await sql.end({ timeout: 5 });
  }
}

postgresTest(
  gate,
  "okm driver test drops only the tables its cases created",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-driver-test-pg-"));
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe("create table okm_changes (id int primary key, note text)");
      await sql.unsafe("create table okm_feed_cursors (name text primary key)");
      await sql.unsafe("insert into okm_changes values (1, 'keep'), (2, 'keep')");
      await sql.unsafe("insert into okm_feed_cursors values ('a')");
      const before = await inventory(database.url);
      for (const driver of ["postgresjs", "pg"]) {
        const ran = await okm(cwd, ["driver", "test", driver, "--url", database.url]);
        expect(ran.stderr).toBe("");
        expect(ran.code).toBe(0);
        expect(ran.stdout).toContain("counts");
        expect(await inventory(database.url)).toBe(before);
      }
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  300_000,
);

postgresTest(
  gate,
  "okm driver test refuses a target with migration history and changes nothing",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-driver-test-history-"));
    try {
      writeFileSync(
        join(cwd, "okmodel.config.ts"),
        [
          `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
          `export default defineConfig({ schema: "./schema.ts", database: ${JSON.stringify(database.url)} });`,
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(cwd, "schema.ts"),
        [
          `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
          'export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey() })] });',
          "",
        ].join("\n"),
      );
      expect((await okm(cwd, ["generate", "init"])).code).toBe(0);
      expect((await okm(cwd, ["migrate", "apply"])).code).toBe(0);
      const before = await inventory(database.url);
      expect(before).toContain("okm_history");
      for (const driver of ["postgresjs", "pg"]) {
        const ran = await okm(cwd, ["driver", "test", driver, "--url", database.url]);
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain("OKM1943");
        expect(ran.stderr).toContain("scratch database");
        expect(ran.stdout).not.toContain("counts");
        expect(await inventory(database.url)).toBe(before);
      }
      expect((await okm(cwd, ["migrate", "status"])).code).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  300_000,
);
