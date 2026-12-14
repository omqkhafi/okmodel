/**
 * The class guard reads comments, strings, and identifiers the way PostgreSQL
 * does. Eight spellings of `alter table … drop column` under a
 * `-- class: expand` label hid the drop from the guard (QA #6, BUG-4): a
 * comment marker inside a quoted identifier, a backslash escape in `E'…'`, and
 * a `$tag$` inside an identifier. Each is refused on a protected target, its
 * column and rows stay, `okm migrate status` says so, and OKM1512 flags it.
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
import { okm } from "./cli-output-harness.js";

const gate = await loadPostgresGate();
const url = primaryUrl();
const root = repoRoot();

type Form = {
  readonly label: string;
  /** The table the statement alters, as its name is spelled in the statement. */
  readonly table: (schemaName: string) => string;
  /** The table's name in the catalog. */
  readonly name: string;
  readonly actions: string;
};

const qualified = (schemaName: string, name: string): string =>
  `"${schemaName}"."${name.replaceAll('"', '""')}"`;

const FORMS: readonly Form[] = [
  {
    label: "1. a double dash inside a quoted column name",
    name: "t",
    table: (s) => qualified(s, "t"),
    actions: `add column "x--" integer, drop column note`,
  },
  {
    label: "2. the same, the drop on the next line",
    name: "t",
    table: (s) => qualified(s, "t"),
    actions: `add column "x--" integer,\n  drop column note`,
  },
  {
    label: "3. a block comment opener and closer in two quoted column names",
    name: "t",
    table: (s) => qualified(s, "t"),
    actions: `add column "a/*" integer, drop column note, add column "*/" integer`,
  },
  {
    label: "4. a block comment opener in the table name",
    name: "okm016/*acct",
    table: (s) => qualified(s, "okm016/*acct"),
    actions: `drop column note, add column "*/" integer`,
  },
  {
    label: "5. an E string that ends in an escaped quote",
    name: "t",
    table: (s) => qualified(s, "t"),
    actions: `add column x text default E'\\'', drop column note`,
  },
  {
    label: "6. an E string with an escaped quote in the middle",
    name: "t",
    table: (s) => qualified(s, "t"),
    actions: `add column x text default E'a\\'b', drop column note, add column y text default 'c'`,
  },
  {
    label: "7. a dollar tag inside two column names",
    name: "t",
    table: (s) => qualified(s, "t"),
    actions: `add column x$a$ integer, drop column note, add column y$a$ integer`,
  },
  {
    label: "8. a dollar tag inside two column names, DROP without COLUMN",
    name: "t",
    table: (s) => `${s}.t`,
    actions: `add column x$q$ integer, drop note, add column z$q$ int`,
  },
];

for (const form of FORMS) {
  postgresTest(
    gate,
    `a hidden column drop is refused on a protected target: ${form.label}`,
    async () => {
      await withPostgresSchema(async (sql, schemaName) => {
        const created = `create table ${qualified(schemaName, form.name)} (id integer, note text)`;
        await applyTo(schemaName, [migration("0001_init", [step(created)])]);
        await sql.unsafe(
          `insert into ${qualified(schemaName, form.name)} values (1, 'keep'), (2, 'me')`,
        );
        const drop = `alter table ${form.table(schemaName)} ${form.actions}`;
        const refused = await catchError(() =>
          applyTo(schemaName, [migration("0002_drop", [labelled(drop)])], { protected: true }),
        );
        expect([codeOf(refused), messageOf(refused)]).toEqual([
          "OKM1850",
          expect.stringContaining("is blocked"),
        ]);
        const columns = await sql<{ column_name: string }[]>`
          select column_name from information_schema.columns
          where table_schema = ${schemaName} and table_name = ${form.name}
          order by ordinal_position
        `;
        expect(columns.map((row) => row.column_name)).toEqual(["id", "note"]);
        const rows = await sql.unsafe(
          `select note from ${qualified(schemaName, form.name)} order by id`,
        );
        expect(rows.map((row) => row.note)).toEqual(["keep", "me"]);

        const cwd = project(schemaName);
        try {
          writeMigration(cwd, "0001_init.sql", fileText("create-table", `${created};`));
          writeMigration(cwd, "0002_drop.sql", fileText("raw-sql", `${drop};`));
          const status = okm(cwd, ["migrate", "status"]);
          expect(status.code).toBe(0);
          const note = status.stdout.split("\n").find((line) => line.startsWith("note:"));
          expect(note).toContain("note: apply is refused here");
          const findings = lintMigrationDirectory(join(cwd, "migrations"), new Set(["0002_drop"]));
          expect(findings.map((finding) => finding.code)).toContain("OKM1512");
        } finally {
          rmSync(cwd, { recursive: true, force: true });
        }
      });
    },
    60_000,
  );
}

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
  const cwd = mkdtempSync(join(tmpdir(), "okm-lexer-"));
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

/** A step the file labels `expand` and `raw-sql`. */
function labelled(sql: string): PlanStep {
  return { ...step(sql), kind: "raw-sql" };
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
