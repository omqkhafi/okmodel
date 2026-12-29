/**
 * A migration role with no `CREATE` on the database uses a schema that already exists.
 *
 * `CREATE SCHEMA IF NOT EXISTS` asks for that right before it looks for the schema, so a database
 * set up with `okm roles apply` alone could not be migrated. The migration file keeps the plain
 * statement and what runs looks first. A schema that is missing is a `forbidden` refusal before
 * any step.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { openPostgres } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { runOkm, type Ran } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = join(import.meta.dir, "..");
const PASSWORD = "role-password-role-password-1";

type Project = {
  readonly database: string;
  readonly mig: string;
  /** Superuser connection to the new database. */
  readonly sql: ReturnType<typeof openPostgres>;
  /** Writes `schema.ts`: `people` in `public`, and `events` in `namespace` when one is given. */
  readonly declare: (namespace?: string, extensions?: string) => void;
  readonly okm: (...argv: readonly string[]) => Promise<Ran>;
  readonly must: (...argv: readonly string[]) => Promise<string>;
  readonly rolesApply: () => Promise<string>;
  /** Text of every generated migration file. */
  readonly files: () => string;
};

/** A new database whose config connects as the migration login. The superuser is the admin. */
async function withProject(
  body: (project: Project) => Promise<void>,
  catalogNamespace?: string,
): Promise<void> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const database = `okm_nc_${suffix}`;
  const mig = `nc_mig_${suffix}`;
  const app = `nc_app_${suffix}`;
  const base = new URL(primaryUrl());
  const urlAs = (role?: string): string => {
    const url = new URL(base.href);
    url.pathname = `/${database}`;
    if (role !== undefined) {
      url.username = role;
      url.password = PASSWORD;
    }
    return url.href;
  };
  const env = {
    ...process.env,
    OKM_NC_ADMIN: urlAs(),
    OKM_NC_MIG: urlAs(mig),
    OKM_NC_APP: urlAs(app),
  };
  const cluster = openPostgres();
  const cwd = mkdtempSync(join(tmpdir(), "okm-no-create-"));
  let sql: ReturnType<typeof openPostgres> | undefined;
  try {
    await cluster.unsafe(`create database ${database}`);
    sql = openPostgres(urlAs());
    writeFileSync(
      join(cwd, "okmodel.config.ts"),
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};
export default defineConfig({
  schema: "./schema.ts",
  database: process.env.OKM_NC_MIG!,${catalogNamespace === undefined ? "" : `\n  namespace: "${catalogNamespace}",`}
  roles: {
    migration: { name: "${mig}", env: "OKM_NC_MIG" },
    app: { name: "${app}", env: "OKM_NC_APP" },
  },
});
`,
    );
    const okm = (...argv: readonly string[]) => runOkm(cwd, argv, env);
    const must = async (...argv: readonly string[]): Promise<string> => {
      const ran = await okm(...argv);
      if (ran.status !== 0) throw new Error(`${argv.join(" ")}\n${ran.out}`);
      return ran.out;
    };
    await body({
      database,
      mig,
      sql,
      okm,
      must,
      declare: (namespace, extensions) => {
        const events =
          namespace === undefined
            ? ""
            : `, table("events", { id: t.identity(), kind: t.text() }, { namespace: "${namespace}" })`;
        writeFileSync(
          join(cwd, "schema.ts"),
          `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};
import { extension } from ${JSON.stringify(join(root, "src/dialects/pg/ext/index.ts"))};
export const app = schema({ tables: [table("people", { email: t.text() })${events}]${extensions === undefined ? "" : `, extensions: [${extensions}]`} });
`,
        );
      },
      rolesApply: () =>
        must("roles", "apply", "--admin-env", "OKM_NC_ADMIN", "--transfer-schema-ownership"),
      files: () => {
        const directory = join(cwd, "migrations");
        return readdirSync(directory, { recursive: true, encoding: "utf8" })
          .filter((name) => name.endsWith(".sql"))
          .map((name) => readFileSync(join(directory, name), "utf8"))
          .join("\n");
      },
    });
  } finally {
    await sql?.end({ timeout: 5 });
    rmSync(cwd, { recursive: true, force: true });
    await cluster.unsafe(`drop database if exists ${database} with (force)`);
    for (const role of [mig, app]) await cluster.unsafe(`drop role if exists ${role}`);
    await cluster.end({ timeout: 5 });
  }
}

async function mayCreate(project: Project): Promise<boolean> {
  const rows = await project.sql<{ held: boolean }[]>`
    select has_database_privilege(${project.mig}, current_database(), 'CREATE') as held`;
  return rows[0]?.held === true;
}

async function tables(project: Project): Promise<string[]> {
  const rows = await project.sql<{ name: string }[]>`
    select schemaname || '.' || tablename as name from pg_tables
    where tablename in ('people', 'events') order by 1`;
  return rows.map((row) => row.name);
}

/** `check` is clean and a second `generate` writes nothing. */
async function settled(project: Project): Promise<void> {
  await project.must("check");
  expect(await project.must("generate", "again")).toContain("no changes");
}

postgresTest(
  gate,
  "a fresh database set up by roles apply alone: apply, check, and generate settle",
  async () => {
    await withProject(async (project) => {
      project.declare("oke");
      expect(await project.rolesApply()).toContain(`schema oke: created, owned by ${project.mig}`);
      await project.must("generate", "init");
      // The file keeps the plain statement, so one written by an older release runs too.
      expect(project.files()).toContain('create schema if not exists "oke"');
      await project.must("migrate", "apply");
      expect(await tables(project)).toEqual(["oke.events", "public.people"]);
      await settled(project);
      expect(await mayCreate(project)).toBe(false);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "push uses a schema that exists",
  async () => {
    await withProject(async (project) => {
      project.declare("oke");
      await project.rolesApply();
      await project.must("push");
      expect(await tables(project)).toEqual(["oke.events", "public.people"]);
      await project.must("check");
      expect(await mayCreate(project)).toBe(false);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a later table in a missing schema is refused before any step, and runs once roles apply made it",
  async () => {
    await withProject(async (project) => {
      project.declare();
      await project.rolesApply();
      await project.must("generate", "init");
      await project.must("migrate", "apply");
      project.declare("oke");
      await project.must("generate", "events");
      const history = () => project.sql`select migration_id, step_index from okm_history`;
      const before = (await history()).length;

      for (const argv of [["migrate", "apply"], ["push"]]) {
        const refused = await project.okm(...argv);
        expect(refused.status).not.toBe(0);
        expect(refused.out).toContain("forbidden");
        expect(refused.out).toContain(
          `Schema oke does not exist, and role ${project.mig} has no CREATE on database ${project.database}`,
        );
        expect(refused.out).toContain("okm roles apply");
        expect(refused.out).toContain(
          `grant create on database "${project.database}" to "${project.mig}"`,
        );
      }
      expect((await history()).length).toBe(before);
      expect(await tables(project)).toEqual(["public.people"]);

      await project.rolesApply();
      await project.must("migrate", "apply");
      expect(await tables(project)).toEqual(["oke.events", "public.people"]);
      await settled(project);
      expect(await mayCreate(project)).toBe(false);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a fresh database whose schema is missing is refused, and left empty",
  async () => {
    await withProject(async (project) => {
      project.declare();
      await project.rolesApply();
      project.declare("oke");
      await project.must("generate", "init");
      const refused = await project.okm("migrate", "apply");
      expect(refused.out).toContain("Schema oke does not exist");
      expect(await tables(project)).toEqual([]);
      const ledger = await project.sql`select to_regclass('okm_history') is null as gone`;
      expect(ledger[0]?.gone).toBe(true);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a missing config namespace is refused with the same words",
  async () => {
    await withProject(async (project) => {
      project.declare();
      await project.rolesApply();
      await project.must("generate", "init");
      await project.sql`drop schema oke`;
      for (const argv of [["migrate", "apply"], ["push"]]) {
        const refused = await project.okm(...argv);
        expect(refused.out).toContain(
          `Schema oke does not exist, and role ${project.mig} has no CREATE on database`,
        );
      }
      expect(await tables(project)).toEqual([]);
    }, "oke");
  },
  120_000,
);

postgresTest(
  gate,
  "an extension whose schema already exists needs no CREATE on the database",
  async () => {
    for (const command of ["apply", "push"]) {
      await withProject(async (project) => {
        const citext = 'extension("citext", { namespace: "extensions" })';
        project.declare(undefined, citext);
        await project.rolesApply();
        // Only a superuser, or a role with CREATE on the database, installs an extension.
        await project.sql.unsafe("create schema extensions");
        await project.sql.unsafe("create extension citext schema extensions");
        await project.sql.unsafe(`grant usage on schema extensions to ${project.mig}`);
        if (command === "apply") {
          await project.must("generate", "init");
          expect(project.files()).toContain('schema "extensions"');
          await project.must("migrate", "apply");
          await settled(project);
        } else {
          await project.must("push");
          await project.must("check");
        }
        expect(await mayCreate(project)).toBe(false);
      });
    }
  },
  180_000,
);
