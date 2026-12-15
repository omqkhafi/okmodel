/**
 * Dollar-quote tags are case-sensitive, the way PostgreSQL reads them (BUG-5).
 *
 * Five forms hide a real `DROP COLUMN` when the statement is lowercased before
 * the lexer reads it. Each is refused on a protected target, with no allow
 * line: OKM1850 from apply, OKM1512 from lint, and the column stays. The
 * reverse, a drop that lives inside `$Q$ … $Q$`, applies as expand. A `delete`
 * inside a string, a quoted name, or a dollar string is not OKM1542. A real
 * `WITH … DELETE` is still refused.
 */

import { expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { repoRoot } from "../scripts/root.js";
import { applyTarget } from "../src/tooling/migrate/apply.js";
import type { StoredMigration } from "../src/tooling/migrate/files.js";
import { lintMigrationDirectory } from "../src/tooling/migrate/lint.js";
import type { PlanStep } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();
const url = primaryUrl();
const root = repoRoot();

const qualified = (schemaName: string, name: string): string =>
  `"${schemaName}"."${name.replaceAll('"', '""')}"`;

/** Real drops that a case-folded tag used to hide. */
const DROPS = [
  "add column x text default $Q$ $q$ $Q$, drop column note",
  "add column x text default $q$ $Q$ $q$, drop column note",
  "add column x text default $Tag$ $tag$ $Tag$, drop column note",
  "add column x text default $Q$ $q$ $Q$, drop note",
  "ADD COLUMN x TEXT DEFAULT $Q$ $q$ $Q$, DROP COLUMN note",
] as const;

postgresTest(
  gate,
  "a case-different dollar tag does not hide a column drop on a protected target",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const table = qualified(schemaName, "t");
      const created = `create table ${table} (id integer, note text)`;
      await applyTo(schemaName, [migration("0001_init", [step(created)])]);
      await sql.unsafe(`insert into ${table} values (1, 'keep'), (2, 'me')`);
      const cwd = project(schemaName);
      try {
        writeMigration(cwd, "0001_init.sql", fileText("create-table", `${created};`));
        let index = 1;
        for (const actions of DROPS) {
          index += 1;
          const drop = `alter table ${table} ${actions}`;
          const id = `${String(index).padStart(4, "0")}_drop`;
          const refused = await catchError(() =>
            applyTo(schemaName, [migration(id, [labelled(drop)])], { protected: true }),
          );
          expect([actions, codeOf(refused), messageOf(refused)]).toEqual([
            actions,
            "OKM1850",
            expect.stringContaining("is blocked"),
          ]);
          writeMigration(cwd, `${id}.sql`, fileText("raw-sql", `${drop};`));
          const findings = lintMigrationDirectory(join(cwd, "migrations"), new Set([id]));
          expect(findings.map((finding) => finding.code)).toContain("OKM1512");
        }
        const columns = await sql<{ column_name: string }[]>`
          select column_name from information_schema.columns
          where table_schema = ${schemaName} and table_name = 't'
          order by ordinal_position
        `;
        expect(columns.map((row) => row.column_name)).toEqual(["id", "note"]);
        const rows = await sql.unsafe(`select note from ${table} order by id`);
        expect(rows.map((row) => row.note)).toEqual(["keep", "me"]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a drop inside a case-different dollar string applies and is not linted as a drop",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const table = qualified(schemaName, "t");
      const created = `create table ${table} (id integer, note text)`;
      await applyTo(schemaName, [migration("0001_init", [step(created)])]);
      const add = `alter table ${table} add column x text default $Q$ $q$, drop column note $Q$`;
      await applyTo(schemaName, [migration("0002_add", [labelled(add, "add-column")])], {
        protected: true,
      });
      const columns = await sql<{ column_name: string }[]>`
        select column_name from information_schema.columns
        where table_schema = ${schemaName} and table_name = 't'
        order by ordinal_position
      `;
      expect(columns.map((row) => row.column_name)).toEqual(["id", "note", "x"]);
      const cwd = project(schemaName);
      try {
        writeMigration(cwd, "0002_add.sql", fileText("add-column", `${add};`));
        const findings = lintMigrationDirectory(join(cwd, "migrations"), new Set(["0002_add"]));
        expect(findings.filter((finding) => finding.severity === "error")).toEqual([]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a delete inside a literal is not OKM1542 and a real CTE delete is refused",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      const table = qualified(schemaName, "t");
      const created = `create table ${table} (id integer)`;
      await applyTo(schemaName, [migration("0001_init", [step(created)])]);
      await sql.unsafe(`insert into ${table} values (1)`);
      const reads = [
        "with s as (select 'delete') select 1",
        'with s as (select 1 as "delete") select "delete" from s',
        "with s as (select $q$ delete $q$) select 1",
      ];
      let index = 1;
      for (const read of reads) {
        index += 1;
        await applyTo(
          schemaName,
          [migration(`${String(index).padStart(4, "0")}_read`, [labelled(read)])],
          { protected: true },
        );
      }
      const write = `with s as (select 1) delete from ${table}`;
      const refused = await catchError(() =>
        applyTo(schemaName, [migration("0009_delete", [labelled(write)])], { protected: true }),
      );
      expect([codeOf(refused), messageOf(refused)]).toEqual([
        "OKM1850",
        expect.stringContaining("is blocked"),
      ]);
      const rows = await sql<{ n: number }[]>`select count(*)::int as n from ${sql(schemaName)}.t`;
      expect(Number(rows[0]?.n)).toBe(1);
      const cwd = project(schemaName);
      try {
        reads.forEach((read, at) => {
          const id = `${String(at + 2).padStart(4, "0")}_read`;
          writeMigration(cwd, `${id}.sql`, fileText("raw-sql", `${read};`));
          const findings = lintMigrationDirectory(join(cwd, "migrations"), new Set([id]));
          expect(findings.map((finding) => finding.code)).not.toContain("OKM1542");
        });
        writeMigration(cwd, "0009_delete.sql", fileText("raw-sql", `${write};`));
        const findings = lintMigrationDirectory(join(cwd, "migrations"), new Set(["0009_delete"]));
        expect(findings.map((finding) => finding.code)).toContain("OKM1542");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  60_000,
);

function fileText(kind: string, sql: string): string {
  return [
    "-- class: expand",
    "-- name: step",
    "",
    "-- class: expand",
    `-- kind: ${kind}`,
    "-- action: ddl",
    "-- lock: ACCESS EXCLUSIVE",
    sql,
    "",
  ].join("\n");
}

function project(schemaName: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-case-"));
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, t, table } from ${pg};`,
      "export const app = schema({",
      '  tables: [table("t", { id: t.integer(), note: t.text() })],',
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  namespace: ${JSON.stringify(schemaName)},`,
      `  database: { url: ${JSON.stringify(url)}, protected: true },`,
      "});",
      "",
    ].join("\n"),
  );
  mkdirSync(join(cwd, "migrations"));
  writeFileSync(join(cwd, "seed.ts"), "export default async function seed(): Promise<void> {}\n");
  return cwd;
}

function writeMigration(cwd: string, file: string, text: string): void {
  const id = file.slice(0, -".sql".length);
  writeFileSync(join(cwd, "migrations", file), text);
  writeFileSync(
    join(cwd, "migrations", `${id}.catalog.json`),
    JSON.stringify({ version: 1, objects: [] }),
  );
}

function applyTo(
  schemaName: string,
  migrations: readonly StoredMigration[],
  options?: { readonly protected?: boolean },
) {
  return applyTarget({
    url,
    target: schemaName,
    protected: options?.protected === true,
    searchPath: schemaName,
    migrations,
  });
}

function migration(id: string, steps: readonly PlanStep[]): StoredMigration {
  return { id, catalogHash: "hash", steps };
}

function step(sql: string): PlanStep {
  return { sql, class: "expand", action: "ddl", lock: "ACCESS EXCLUSIVE", transactional: true };
}

/** A step the file labels `expand`. */
function labelled(sql: string, kind: PlanStep["kind"] = "raw-sql"): PlanStep {
  return { ...step(sql), kind };
}

async function catchError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}

function codeOf(error: unknown): string | undefined {
  return error instanceof OkmError ? error.code : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "";
}
