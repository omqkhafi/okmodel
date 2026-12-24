/**
 * Removing an enum label with `--replace`, with rows, on a real database.
 *
 * A one-for-one rename (`team` becomes `business`) is `alter type ... rename
 * value`: catalog only, no table rewrite, rows read the new label. A
 * replacement into a label the type already has keeps the type swap, and a
 * replacement into a label the type does not have yet moves the rows with a
 * `case` in the column cast, because the old type has no such label to update to.
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { planMigration } from "../src/tooling/migrate/plan.js";
import { parseReplace } from "../src/tooling/migrate/values.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

function accounts(labels: readonly string[]): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("accounts", { id: t.integer().primaryKey(), plan: t.enum("plan", ${JSON.stringify(labels)}) })] });\n`;
}

type Project = {
  readonly dir: string;
  readonly database: Awaited<ReturnType<typeof createIsolatedDatabase>>;
};

async function project(labels: readonly string[]): Promise<Project> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-enum-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
  );
  writeFileSync(join(dir, "schema.ts"), accounts(labels));
  expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
  expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
  return { dir, database };
}

async function dispose(p: Project): Promise<void> {
  rmSync(p.dir, { recursive: true, force: true });
  await p.database.close();
}

async function rowsOf(url: string): Promise<string[]> {
  const sql = openPostgres(url);
  try {
    const rows = await sql.unsafe<{ id: number; plan: string }[]>(
      "select id, plan::text as plan from accounts order by id",
    );
    return rows.map((row) => `${String(row.id)}:${row.plan}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function seed(url: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    await sql.unsafe(
      "insert into accounts (id, plan) values (1, 'free'), (2, 'team'), (3, 'team'), (4, 'pro')",
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function lastFile(dir: string): string {
  const files = readdirSync(join(dir, "migrations")).filter((file) => file.endsWith(".sql"));
  const last = files.sort().at(-1) ?? "";
  return readFileSync(join(dir, "migrations", last), "utf8");
}

postgresTest(
  gate,
  "a one-for-one label rename keeps the rows and reads the new label",
  async () => {
    const p = await project(["free", "team", "pro"]);
    try {
      await seed(p.database.url);
      writeFileSync(join(p.dir, "schema.ts"), accounts(["free", "business", "pro"]));
      const generated = await okm(
        p.dir,
        ["generate", "rename_team", "--replace", "accounts.plan.team=business"],
        ENV,
      );
      expect(generated.code).toBe(0);
      const file = lastFile(p.dir);
      expect(file).toContain(`alter type "public"."plan" rename value 'team' to 'business'`);
      expect(file).not.toContain("plan_old");
      expect(file).not.toContain("update ");
      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(0);
      expect(await rowsOf(p.database.url)).toEqual(["1:free", "2:business", "3:business", "4:pro"]);
      expect((await okm(p.dir, ["migrate", "verify"], ENV)).code).toBe(0);
    } finally {
      await dispose(p);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "replacing a label with one the type already has moves the rows and swaps the type",
  async () => {
    const p = await project(["free", "team", "pro"]);
    try {
      await seed(p.database.url);
      writeFileSync(join(p.dir, "schema.ts"), accounts(["free", "pro"]));
      const refused = await okm(
        p.dir,
        ["generate", "drop_team", "--replace", "accounts.plan.team=pro"],
        ENV,
      );
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1513");
      expect(refused.stderr).toContain("already moves every column");
      expect(refused.stderr).toContain("Confirm that each row with a removed label");
      expect(refused.stderr).not.toContain("Move every column off the enum first");
      expect(
        (
          await okm(
            p.dir,
            [
              "generate",
              "drop_team",
              "--replace",
              "accounts.plan.team=pro",
              "--ack",
              "OKM1513=the plan moves every column first",
            ],
            ENV,
          )
        ).code,
      ).toBe(0);
      expect(lastFile(p.dir)).toContain("plan_old");
      expect((await okm(p.dir, ["migrate", "apply"], ENV)).code).toBe(0);
      expect(await rowsOf(p.database.url)).toEqual(["1:free", "2:pro", "3:pro", "4:pro"]);
    } finally {
      await dispose(p);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "replacing two labels with one new label moves the rows in the type swap",
  async () => {
    const p = await project(["free", "team", "pro"]);
    try {
      await seed(p.database.url);
      writeFileSync(join(p.dir, "schema.ts"), accounts(["free", "business"]));
      const generated = await okm(
        p.dir,
        [
          "generate",
          "merge",
          "--replace",
          "accounts.plan.team=business",
          "--replace",
          "accounts.plan.pro=business",
          "--ack",
          "OKM1513=the plan moves every column first",
        ],
        ENV,
      );
      expect(generated.code).toBe(0);
      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.stderr).not.toContain("invalid input value for enum");
      expect(applied.code).toBe(0);
      expect(await rowsOf(p.database.url)).toEqual([
        "1:free",
        "2:business",
        "3:business",
        "4:business",
      ]);
    } finally {
      await dispose(p);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "the lock label of add-enum-value, rename-enum and create-enum matches pg_locks",
  async () => {
    const colored = (labels: readonly string[]) =>
      schema({
        tables: [
          table("lock_tasks", {
            id: t.integer().primaryKey(),
            status: t.enum("lock_color", labels),
          }),
        ],
      });
    const added = planMigration({
      before: colored(["red", "blue"]).catalog,
      after: colored(["red", "green", "blue"]).catalog,
      name: "add",
    });
    const renamed = planMigration({
      before: colored(["red", "blue"]).catalog,
      after: colored(["red", "navy"]).catalog,
      replacements: [parseReplace("lock_tasks.status.blue=navy")],
      name: "rename",
    });
    const created = planMigration({
      before: schema({ tables: [] }).catalog,
      after: colored(["red"]).catalog,
      name: "create",
    });
    const addStep = added.steps.find((step) => step.kind === "add-enum-value");
    const renameStep = renamed.steps.find((step) => step.kind === "rename-enum");
    const createStep = created.steps.find((step) => step.kind === "create-enum");
    expect(addStep?.lock).toBe("ExclusiveLock on the type, no table lock");
    expect(renameStep?.lock).toBe("ExclusiveLock on the type, no table lock");
    expect(createStep?.lock).toBe("AccessShareLock on the new type, no table lock");
    expect(renameStep?.sql).toContain("rename value 'blue' to 'navy'");

    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const held = async (statement: string): Promise<string[]> => {
      try {
        return await sql.begin(async (tx) => {
          await tx.unsafe(statement);
          const rows = await tx.unsafe<{ mode: string; kind: string; name: string }[]>(
            `select l.mode, l.locktype as kind, coalesce(t.typname, c.relname) as name
               from pg_locks l
               left join pg_type t on l.locktype = 'object' and l.classid = 'pg_type'::regclass and t.oid = l.objid
               left join pg_class c on l.locktype = 'relation' and c.oid = l.relation
              where l.pid = pg_backend_pid() and l.locktype in ('object', 'relation')
                and coalesce(t.typname, c.relname, '') in ('lock_color', 'lock_tasks', 'lock_new')`,
          );
          throw Object.assign(new Error("held"), { rows });
        });
      } catch (error) {
        const rows = (error as { rows?: { mode: string; kind: string; name: string }[] }).rows;
        if (rows === undefined) throw error;
        return rows.map((row) => `${row.kind}:${row.mode}:${row.name}`).sort();
      }
    };
    try {
      await sql.unsafe(
        `create type lock_color as enum ('red', 'blue'); create table lock_tasks (id int primary key, status lock_color)`,
      );
      expect(await held(`alter type lock_color add value 'green'`)).toEqual([
        "object:ExclusiveLock:lock_color",
      ]);
      expect(await held(`alter type lock_color rename value 'blue' to 'navy'`)).toEqual([
        "object:ExclusiveLock:lock_color",
      ]);
      expect(await held(`create type lock_new as enum ('a')`)).toEqual([
        "object:AccessShareLock:lock_new",
      ]);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);
