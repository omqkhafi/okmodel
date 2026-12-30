/**
 * `okm push` refuses a plan that weakens row-level security (OKM1550, N-40).
 *
 * Push runs no other lint. A plan that drops a policy or disables row-level
 * security stops before any statement, and the message names the way
 * through: generate, review, apply with `-- okm-allow OKM1550: <reason>`.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { runEntry } from "../packages/harness/src/in-process.js";

const gate = await loadPostgresGate();
const root = repoRoot();

const TENANT = [
  `import { rlsTenancy } from ${JSON.stringify(join(root, "src/runtime/tenancy/index.ts"))};`,
  `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
  'const notes = table("notes", { id: t.id({ supplied: true }), title: t.text() });',
  "export const app = schema({",
  '  casing: "snake",',
  '  tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }),',
  "  tables: [notes],",
  "});",
].join("\n");

const WIDER = TENANT.replace(
  'const notes = table("notes", { id: t.id({ supplied: true }), title: t.text() });',
  'const notes = table("notes", { id: t.id({ supplied: true }), title: t.text(), body: t.text().nullable() });',
);

const UNSCOPED = [
  `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
  'const notes = table("notes", { id: t.id({ supplied: true }), title: t.text() });',
  'export const app = schema({ casing: "snake", tables: [notes] });',
].join("\n");

postgresTest(
  gate,
  "okm push refuses a plan that drops a policy, names the way through, and changes nothing",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-push-rls-"));
    try {
      writeConfig(cwd, database.url);
      writeFileSync(join(cwd, "schema.ts"), TENANT);
      expect(await cli(cwd, ["push"])).toMatch(/applied push-1/);
      const policies = await policyNames(sql);
      expect(policies.length).toBeGreaterThan(0);

      writeFileSync(join(cwd, "schema.ts"), WIDER);
      expect(await cli(cwd, ["push"])).toMatch(/applied push-2/);
      // Dropping the column is OKM1512 in a migration file. Push lints OKM1550 only.

      writeFileSync(join(cwd, "schema.ts"), TENANT);
      expect(await cli(cwd, ["push"])).toMatch(/applied push-3/);

      writeFileSync(join(cwd, "schema.ts"), UNSCOPED);
      const refused = await failure(cwd, ["push"]);
      expect(refused).toContain("OKM1550");
      expect(refused).toMatch(/drops a policy|disables row level security/);
      expect(refused).toContain("okm generate");
      expect(refused).toContain("-- okm-allow OKM1550");
      expect(await policyNames(sql)).toEqual(policies);
      expect(await rowSecurity(sql)).toBe(true);
      expect(await historyIds(sql)).toEqual(["push-1", "push-2", "push-3"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);

/** A table whose policy compares `st`, a column whose type the pushes change. */
function compared(column: string, value: string): string {
  return [
    `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
    `import ${JSON.stringify(join(root, "src/dialects/pg/policy.ts"))};`,
    `const notes = table("notes", { id: t.integer().primaryKey(), st: ${column} }, { policies: () => ({ own: { for: "select", to: "public", using: { st: ${value} } } }) });`,
    "export const app = schema({ tables: [notes] });",
  ].join("\n");
}

for (const [name, from, to, value, changed] of [
  ["varchar to text", "t.varchar(10)", `t.text()`, `"a"`, `"b"`],
  ["integer to bigint", "t.integer()", "t.bigint()", "1", "2"],
] as const) {
  postgresTest(
    gate,
    `okm push changes a column from ${name} under a policy that stays, and not under one that changes`,
    async () => {
      const database = await createIsolatedDatabase();
      const sql = openPostgres(database.url);
      const cwd = mkdtempSync(join(tmpdir(), "okm-push-rls-"));
      const type = async (): Promise<unknown> =>
        (
          await sql.unsafe(
            "select format_type(atttypid, atttypmod) as type from pg_attribute where attrelid = 'public.notes'::regclass and attname = 'st'",
          )
        )[0]?.["type"];
      try {
        writeConfig(cwd, database.url);
        writeFileSync(join(cwd, "schema.ts"), compared(from, value));
        await cli(cwd, ["push"]);
        const before = await type();

        writeFileSync(join(cwd, "schema.ts"), compared(to, changed));
        const refused = await failure(cwd, ["push"]);
        expect(refused).toContain("OKM1550");
        expect(await type()).toBe(before);

        writeFileSync(join(cwd, "schema.ts"), compared(to, value));
        expect(await cli(cwd, ["push"])).toMatch(/applied push-2/);
        expect(await type()).not.toBe(before);
        expect(await policyNames(sql)).toEqual(["own"]);
        expect(await cli(cwd, ["push"])).toContain("no changes");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await sql.end({ timeout: 5 });
        await database.close();
      }
    },
    120_000,
  );
}

type Sql = ReturnType<typeof openPostgres>;

async function policyNames(sql: Sql): Promise<readonly string[]> {
  const rows = await sql<{ name: string }[]>`
    select polname as name from pg_policy where polrelid = 'public.notes'::regclass order by 1
  `;
  return rows.map((row) => row.name);
}

async function rowSecurity(sql: Sql): Promise<boolean> {
  const rows = await sql<{ on: boolean }[]>`
    select relrowsecurity as on from pg_class where oid = 'public.notes'::regclass
  `;
  return rows[0]?.on === true;
}

async function historyIds(sql: Sql): Promise<readonly string[]> {
  const rows = await sql<{ id: string }[]>`
    select distinct migration_id as id from okm_history order by 1
  `;
  return rows.map((row) => row.id);
}

function writeConfig(cwd: string, url: string): void {
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
}

async function cli(cwd: string, argv: readonly string[]): Promise<string> {
  const result = await runEntry(cwd, argv);
  if (result.code !== 0) throw new Error(result.stderr.length > 0 ? result.stderr : result.stdout);
  return result.stdout;
}

async function failure(cwd: string, argv: readonly string[]): Promise<string> {
  const result = await runEntry(cwd, argv);
  expect(result.code).not.toBe(0);
  return `${result.stdout}${result.stderr}`;
}
