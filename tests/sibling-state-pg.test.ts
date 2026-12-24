/**
 * Sibling migration files and what the target's history says about them.
 *
 * Two branches generate a migration from one parent. The file that already
 * ran on a target is the one to keep. A database provisioned from one
 * sibling's head never ran the other, and a provision mark whose file is
 * gone cannot be replayed.
 */

import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

function config(url: string): string {
  return `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)} });\n`;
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

/** Moves the files of one migration out of the project. */
function setAside(dir: string, prefix: string, to: string): void {
  for (const file of readdirSync(join(dir, "migrations"))) {
    if (!file.startsWith(prefix)) continue;
    cpSync(join(dir, "migrations", file), join(to, file));
    rmSync(join(dir, "migrations", file));
  }
}

function bring(dir: string, from: string): void {
  for (const file of readdirSync(from)) cpSync(join(from, file), join(dir, "migrations", file));
}

type Project = {
  readonly dir: string;
  readonly aside: string;
  readonly database: Awaited<ReturnType<typeof createIsolatedDatabase>>;
};

async function project(): Promise<Project> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-sib-"));
  const aside = mkdtempSync(join(tmpdir(), "okm-sib-aside-"));
  writeFileSync(join(dir, "okmodel.config.ts"), config(database.url));
  writeFileSync(join(dir, "schema.ts"), users(""));
  expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
  return { dir, aside, database };
}

async function dispose(p: Project): Promise<void> {
  rmSync(p.dir, { recursive: true, force: true });
  rmSync(p.aside, { recursive: true, force: true });
  await p.database.close();
}

postgresTest(
  gate,
  "the sibling that already ran is the one kept, whatever its name",
  async () => {
    const p = await project();
    try {
      // The target ran 0002_z_locale. The merge brings 0002_a_avatar, which sorts first.
      expect((await okm(p.dir, ["migrate", "apply"], ENV)).code).toBe(0);
      writeFileSync(join(p.dir, "schema.ts"), users(", avatar: t.text().nullable()"));
      expect((await okm(p.dir, ["generate", "a_avatar"], ENV)).code).toBe(0);
      setAside(p.dir, "0002_a_avatar", p.aside);
      writeFileSync(join(p.dir, "schema.ts"), users(", locale: t.text().nullable()"));
      expect((await okm(p.dir, ["generate", "z_locale"], ENV)).code).toBe(0);
      expect((await okm(p.dir, ["migrate", "apply"], ENV)).code).toBe(0);
      const rows = openPostgres(p.database.url);
      try {
        await rows.unsafe("insert into users (id, name) values (1, 'ada')");
      } finally {
        await rows.end({ timeout: 5 });
      }
      bring(p.dir, p.aside);
      writeFileSync(
        join(p.dir, "schema.ts"),
        users(", avatar: t.text().nullable(), locale: t.text().nullable()"),
      );

      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("OKM1548");
      expect(applied.stderr).toContain("0002_z_locale already ran on target default");
      expect(applied.stderr).toContain("Delete 0002_a_avatar.sql and 0002_a_avatar.catalog.json");
      expect(applied.stderr).not.toContain("Delete 0002_z_locale");

      const generated = await okm(p.dir, ["generate", "fix"], ENV);
      expect(generated.code).toBe(1);
      expect(generated.stderr).toContain("0002_z_locale already ran");
      expect(generated.stderr).toContain("Delete 0002_a_avatar.sql");

      rmSync(join(p.dir, "migrations", "0002_a_avatar.sql"));
      rmSync(join(p.dir, "migrations", "0002_a_avatar.catalog.json"));
      expect((await okm(p.dir, ["generate", "fix"], ENV)).code).toBe(0);
      expect((await okm(p.dir, ["migrate", "apply"], ENV)).code).toBe(0);
      expect(await columns(p.database.url)).toEqual(["avatar", "id", "locale", "name"]);
      const kept = openPostgres(p.database.url);
      try {
        const found = await kept.unsafe<{ name: string }[]>("select name from users where id = 1");
        expect(found.map((row) => row.name)).toEqual(["ada"]);
      } finally {
        await kept.end({ timeout: 5 });
      }
    } finally {
      await dispose(p);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "siblings that ran on different targets say so and delete neither",
  async () => {
    const staging = await createIsolatedDatabase();
    const production = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-sib-split-"));
    const branchA = mkdtempSync(join(tmpdir(), "okm-sib-split-a-"));
    const branchB = mkdtempSync(join(tmpdir(), "okm-sib-split-b-"));
    const apply = async (target: string) =>
      await okm(dir, ["migrate", "apply", "--target", target], ENV);
    try {
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", targets: { staging: ${JSON.stringify(staging.url)}, production: ${JSON.stringify(production.url)} } });\n`,
      );
      writeFileSync(join(dir, "schema.ts"), users(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await apply("staging")).code).toBe(0);
      expect((await apply("production")).code).toBe(0);
      writeFileSync(join(dir, "schema.ts"), users(", avatar: t.text().nullable()"));
      expect((await okm(dir, ["generate", "a_avatar"], ENV)).code).toBe(0);
      setAside(dir, "0002_a_avatar", branchA);
      writeFileSync(join(dir, "schema.ts"), users(", locale: t.text().nullable()"));
      expect((await okm(dir, ["generate", "b_locale"], ENV)).code).toBe(0);
      setAside(dir, "0002_b_locale", branchB);
      // Staging ran branch A's file, production ran branch B's.
      bring(dir, branchA);
      expect((await apply("staging")).code).toBe(0);
      setAside(dir, "0002_a_avatar", branchA);
      bring(dir, branchB);
      expect((await apply("production")).code).toBe(0);
      bring(dir, branchA);

      const refused = await apply("staging");
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1548");
      const generated = await okm(dir, ["generate", "fix"], ENV);
      expect(generated.code).toBe(1);
      expect(generated.stderr).toContain("Both ran, on different targets");
      expect(generated.stderr).toContain("0002_a_avatar ran on target staging");
      expect(generated.stderr).toContain("0002_b_locale ran on target production");
      expect(generated.stderr).toContain("Neither file can be deleted");
      expect(generated.stderr).not.toContain("Delete 0002_");
      const doctor = await okm(dir, ["doctor"], ENV);
      expect(doctor.stdout).toContain("Both ran, on different targets");
    } finally {
      for (const path of [dir, branchA, branchB]) rmSync(path, { recursive: true, force: true });
      await staging.close();
      await production.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a database provisioned from one sibling's head refuses the other sibling",
  async () => {
    const p = await project();
    try {
      writeFileSync(join(p.dir, "schema.ts"), users(", labels: t.text().nullable()"));
      expect((await okm(p.dir, ["generate", "add_labels"], ENV)).code).toBe(0);
      setAside(p.dir, "0002_add_labels", p.aside);
      writeFileSync(join(p.dir, "schema.ts"), users(", priority: t.integer().nullable()"));
      expect((await okm(p.dir, ["generate", "add_priority"], ENV)).code).toBe(0);
      // Provision from the head of one branch: no migration step runs.
      const provisioned = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(provisioned.code).toBe(0);
      expect(await columns(p.database.url)).toEqual(["id", "name", "priority"]);

      bring(p.dir, p.aside);
      writeFileSync(
        join(p.dir, "schema.ts"),
        users(", labels: t.text().nullable(), priority: t.integer().nullable()"),
      );
      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("OKM1548");
      expect(applied.stderr).toContain("provisioned from 0002_add_priority");
      expect(applied.stderr).toContain("0002_add_labels never ran");
      expect(await columns(p.database.url)).toEqual(["id", "name", "priority"]);

      const status = await okm(p.dir, ["migrate", "status"], ENV);
      expect(status.stdout).not.toMatch(/\tcurrent\t/);
    } finally {
      await dispose(p);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a provision mark whose file is gone is refused, and 0001 is never replayed",
  async () => {
    const p = await project();
    try {
      writeFileSync(join(p.dir, "schema.ts"), users(", priority: t.integer().nullable()"));
      expect((await okm(p.dir, ["generate", "add_priority"], ENV)).code).toBe(0);
      expect((await okm(p.dir, ["migrate", "apply"], ENV)).code).toBe(0);
      rmSync(join(p.dir, "migrations", "0002_add_priority.sql"));
      rmSync(join(p.dir, "migrations", "0002_add_priority.catalog.json"));
      writeFileSync(
        join(p.dir, "schema.ts"),
        users(", priority: t.integer().nullable(), labels: t.text().nullable()"),
      );
      expect((await okm(p.dir, ["generate", "add_both"], ENV)).code).toBe(0);

      const applied = await okm(p.dir, ["migrate", "apply"], ENV);
      expect(applied.code).toBe(1);
      expect(applied.stderr).toContain("provisioned from a file that is gone");
      expect(applied.stderr).toContain("0002_add_priority");
      expect(applied.stderr).not.toContain("already exists");
      expect(await columns(p.database.url)).toEqual(["id", "name", "priority"]);
    } finally {
      await dispose(p);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "okm migrate verify prints each code once",
  async () => {
    const p = await project();
    try {
      writeFileSync(join(p.dir, "schema.ts"), users(", avatar: t.text().nullable()"));
      expect((await okm(p.dir, ["generate", "a_avatar"], ENV)).code).toBe(0);
      setAside(p.dir, "0002_a_avatar", p.aside);
      writeFileSync(join(p.dir, "schema.ts"), users(", locale: t.text().nullable()"));
      expect((await okm(p.dir, ["generate", "b_locale"], ENV)).code).toBe(0);
      bring(p.dir, p.aside);
      const checked = await okm(p.dir, ["migrate", "verify"], ENV);
      expect(checked.code).toBe(1);
      const first = checked.stderr.split("\n")[0] ?? "";
      expect(first.startsWith("error OKM1548: ")).toBe(true);
      expect(first.slice("error OKM1548: ".length)).not.toContain("OKM1548");
      expect(checked.stderr).not.toContain("OKM1548: OKM1548");
      // The other failures keep their own code, one per line, indented under the first.
      expect(checked.stderr).toContain("\n  OKM1547 ");
    } finally {
      await dispose(p);
    }
  },
  60_000,
);
