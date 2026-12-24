/**
 * A new NOT NULL column on a target with no rows, or one that does not answer.
 *
 * `okm generate` writes the safe plan: add it nullable, add the check `NOT
 * VALID`, validate, set not null, drop the check. Apply refuses it before it
 * changes anything when rows have no value. It never advises `--ack OKM1525`.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
/** Nothing listens here, so the read of the target is skipped at once. */
const UNREACHABLE = "postgres://okm:okm@127.0.0.1:1/okm";

function notes(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("notes", { id: t.integer().primaryKey(), title: t.text()${extra} })] });\n`;
}

function config(url: string): string {
  return `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)} });\n`;
}

async function query<T extends object>(url: string, text: string): Promise<T[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe<T[]>(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function newest(dir: string): string {
  const files = readdirSync(join(dir, "migrations")).filter((file) => file.endsWith(".sql"));
  return readFileSync(join(dir, "migrations", files.sort().at(-1) ?? ""), "utf8");
}

postgresTest(
  gate,
  "a target that does not answer gets the safe plan, and apply stops on rows before it changes anything",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-required-"));
    try {
      writeFileSync(join(dir, "okmodel.config.ts"), config(database.url));
      writeFileSync(join(dir, "schema.ts"), notes(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      await query(database.url, "insert into notes (id, title) values (1, 'a'), (2, 'b')");

      // The author's machine cannot reach the target.
      writeFileSync(join(dir, "okmodel.config.ts"), config(UNREACHABLE));
      writeFileSync(join(dir, "schema.ts"), notes(", body: t.text()"));
      const generated = await okm(dir, ["generate", "add_body"], ENV);
      expect(generated.stderr).not.toContain("OKM1510");
      expect(generated.stderr).not.toContain("--ack OKM1525");
      expect(generated.stderr).toContain(
        "Apply will stop before changing anything if rows are left.",
      );
      expect(generated.code).toBe(0);
      const file = newest(dir);
      expect(file).toContain('add column "body" text;');
      expect(file).not.toContain('add column "body" text not null');
      expect(file).toContain('check ("body" is not null) not valid');
      expect(file).toContain("validate constraint");
      expect(file).toContain("-- kind: set-not-null");
      expect(file).toContain("drop constraint");

      // The shared database has rows. Apply stops before step 1.
      writeFileSync(join(dir, "okmodel.config.ts"), config(database.url));
      const before = await query<{ n: string }>(
        database.url,
        "select count(*)::text as n from okm_history",
      );
      const applied = await okm(dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("OKM1525");
      expect(applied.stderr).toContain("notes.body has 2 rows with no value");
      expect(applied.stderr).toContain("Nothing was changed.");
      expect(applied.stderr).toContain("--fill notes.body=<expression>");
      expect(applied.stderr).toContain("constant .default()");
      expect(applied.stderr).toContain("write a new migration");
      expect(applied.stderr).not.toContain("add a data migration");
      const columns = await query<{ column_name: string }>(
        database.url,
        "select column_name from information_schema.columns where table_name = 'notes' order by 1",
      );
      expect(columns.map((row) => row.column_name)).toEqual(["id", "title"]);
      const after = await query<{ n: string }>(
        database.url,
        "select count(*)::text as n from okm_history",
      );
      expect(after[0]?.n).toBe(before[0]?.n);

      // Empty the table: the same file applies.
      await query(database.url, "delete from notes");
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      const nullable = await query<{ is_nullable: string }>(
        database.url,
        "select is_nullable from information_schema.columns where table_name = 'notes' and column_name = 'body'",
      );
      expect(nullable[0]?.is_nullable).toBe("NO");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a target with rows refuses generate with --fill or a constant default, and not --allow",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-required-rows-"));
    try {
      writeFileSync(join(dir, "okmodel.config.ts"), config(database.url));
      writeFileSync(join(dir, "schema.ts"), notes(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      await query(database.url, "insert into notes (id, title) values (1, 'a')");
      writeFileSync(join(dir, "schema.ts"), notes(", body: t.text()"));
      const refused = await okm(dir, ["generate", "add_body"], ENV);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1525");
      expect(refused.stderr).toContain("--fill notes.body=<sql expression>");
      expect(refused.stderr).toContain("constant .default()");
      expect(refused.stderr).not.toContain("--ack OKM1525");

      const filled = await okm(dir, ["generate", "add_body", "--fill", "notes.body=''"], ENV);
      expect(filled.code).toBe(0);
      const file = newest(dir);
      // The same class and kind as the manual path in the required-column guide.
      expect(file).toMatch(/-- class: contract\n-- kind: set-not-null\n/);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      const rows = await query<{ body: string }>(database.url, "select body from notes");
      expect(rows.map((row) => row.body)).toEqual([""]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a fresh database with no table yet gets the safe plan instead of a driver error",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-required-fresh-"));
    try {
      writeFileSync(join(dir, "okmodel.config.ts"), config(database.url));
      writeFileSync(join(dir, "schema.ts"), notes(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      writeFileSync(join(dir, "schema.ts"), notes(", body: t.text()"));
      const generated = await okm(dir, ["generate", "add_body"], ENV);
      expect(generated.stderr).not.toContain("does not exist");
      expect(generated.code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);
