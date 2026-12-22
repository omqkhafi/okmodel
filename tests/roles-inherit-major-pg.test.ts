/**
 * `inherit: false` by server major. PostgreSQL 15 has no `INHERIT` grant option, so `okm roles apply`
 * refuses it and names `alter role ... noinherit`, and `okm check` gives the OKM2133 and OKM1910 fixes that work there.
 */

import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { run } from "../src/tooling/migrate/commands.js";
import type { MigrateConfig } from "../src/tooling/migrate/config.js";
import { checkProject } from "../src/tooling/migrate/project.js";
import { applyRoles } from "../src/tooling/migrate/roles-cmd.js";

const gate = await loadPostgresGate();
const root = join(import.meta.dir, "..");

type Context = {
  readonly url: string;
  readonly sql: ReturnType<typeof openPostgres>;
  readonly env: string;
  readonly major: number;
  readonly names: { readonly migration: string; readonly app: string; readonly console: string };
};

async function withRoles(body: (context: Context) => Promise<void>): Promise<void> {
  const suffix = randomBytes(4).toString("hex");
  const names = {
    migration: `okm_nh_mig_${suffix}`,
    app: `okm_nh_app_${suffix}`,
    console: `okm_nh_con_${suffix}`,
  };
  const env = `OKM_NOINHERIT_${suffix}`.toUpperCase();
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    process.env[env] = database.url;
    const version = await sql<{ v: string }[]>`select current_setting('server_version_num') as v`;
    const major = Math.floor(Number(version[0]?.v ?? 0) / 10_000);
    await body({ url: database.url, sql, env, major, names });
  } finally {
    delete process.env[env];
    await sql.end({ timeout: 5 });
    await database.close();
    const cleanup = openPostgres();
    try {
      for (const name of [names.console, names.app, names.migration]) {
        await cleanup.unsafe(`drop role if exists ${quoteIdent(name)}`);
      }
    } finally {
      await cleanup.end({ timeout: 5 });
    }
  }
}

function config(names: Context["names"], member: unknown): MigrateConfig {
  return {
    schema: "./schema.ts",
    roles: {
      migration: { name: names.migration },
      app: { name: names.app },
      console: { name: names.console, memberOf: [member] },
    },
  } as unknown as MigrateConfig;
}

function writeProject(cwd: string, url: string, roles: unknown): void {
  mkdirSync(join(cwd, "migrations"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
      'const runs = table("runs", { id: t.integer().primaryKey() }, { grants: { app: "write", console: [] } });',
      "export default schema({ tables: [runs] });",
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
      `  database: ${JSON.stringify(url)},`,
      `  roles: ${JSON.stringify(roles)},`,
      "});",
      "",
    ].join("\n"),
  );
}

postgresTest(
  gate,
  "roles apply takes inherit: false on 16+, and on 15 refuses it and names noinherit",
  async () => {
    await withRoles(async ({ sql, env, major, names }) => {
      await sql.unsafe("create table plain (id int)");
      const reads = async (): Promise<boolean> => {
        const rows = await sql<{ ok: boolean }[]>`
          select has_table_privilege(${names.console}, 'plain', 'SELECT') as ok`;
        return rows[0]?.ok === true;
      };
      const declared = config(names, { role: "app", inherit: false });
      if (major >= 16) {
        await applyRoles(declared, env, {}, false);
        await sql.unsafe(`grant select on plain to ${quoteIdent(names.app)}`);
        expect(await reads()).toBe(false);
        return;
      }
      let caught: unknown;
      try {
        await applyRoles(declared, env, {}, false);
      } catch (error) {
        caught = error;
      }
      expect((caught as OkmError).code).toBe("OKM1914");
      expect((caught as OkmError).fix?.summary).toBe(
        `PostgreSQL 15 takes no inherit option on a grant. Write the membership as "app", run okm roles apply, then run alter role "${names.console}" noinherit. That stops ${names.console} inheriting from every role it is a member of.`,
      );
      const created = await sql`select 1 from pg_roles where rolname = ${names.console}`;
      expect(created.length).toBe(0);

      // The fix as written, then a second apply that must leave it in place.
      await applyRoles(config(names, "app"), env, {}, false);
      await sql.unsafe(`grant select on plain to ${quoteIdent(names.app)}`);
      expect(await reads()).toBe(true);
      await sql.unsafe(`alter role ${quoteIdent(names.console)} noinherit`);
      await applyRoles(config(names, "app"), env, {}, false);
      expect(await reads()).toBe(false);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "okm check gives the OKM2133 fix for the target's major",
  async () => {
    await withRoles(async ({ url, sql, env, major, names }) => {
      await applyRoles(config(names, "app"), env, {}, false);
      const cwd = mkdtempSync(join(tmpdir(), "okm-noinherit-"));
      try {
        writeProject(cwd, url, config(names, "app").roles);
        const check = async (...flags: string[]): Promise<string> => {
          let out = "";
          await run(["check", ...flags], {
            cwd,
            stdout: (text: string) => {
              out += text;
            },
          });
          return out;
        };
        const out = await check();
        const fix =
          major >= 16
            ? "Use memberOf { inherit: false } on the role, or drop the key from grants."
            : "PostgreSQL 15 has no inherit option on a grant. Drop the key from grants, or name the role plainly in memberOf, and run alter role <login> noinherit (the login then inherits from no role). This check then drops the finding.";
        expect(out).toContain("OKM2133");
        expect(out).toContain(`-- fix: ${fix}\n`);

        // NOINHERIT stops inheritance on 15. From 16 the grant keeps its own option.
        await sql.unsafe(`alter role ${quoteIdent(names.console)} noinherit`);
        const after = await check();
        if (major >= 16) expect(after).toContain("OKM2133");
        else expect(after).not.toContain("OKM2133");
        expect(await check("--lint-only")).toContain("OKM2133");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  120_000,
);

postgresTest(
  gate,
  "okm check gives the OKM1910 SQL-name fix for the target's major, and both without one",
  async () => {
    await withRoles(async ({ url, major, names }) => {
      const cwd = mkdtempSync(join(tmpdir(), "okm-sqlname-"));
      try {
        writeProject(cwd, url, config(names, names.app).roles);
        const refusal = async (lintOnly: boolean): Promise<OkmError> => {
          try {
            await checkProject(cwd, undefined, { lintOnly });
          } catch (error) {
            return error as OkmError;
          }
          throw new Error("okm check accepted a SQL name in memberOf");
        };
        const login = quoteIdent(names.console);
        const live = await refusal(false);
        expect(live.code).toBe("OKM1910");
        expect(live.fix?.summary).toBe(
          major >= 16
            ? 'Write memberOf: ["app"] (or { role: "app", inherit: false }) instead of the SQL name.'
            : `Write memberOf: ["app"] instead of the SQL name. PostgreSQL 15 has no inherit option on a grant: to stop inheritance, run alter role ${login} noinherit (the login then inherits from no role).`,
        );
        expect((await refusal(true)).fix?.summary).toBe(
          `Write memberOf: ["app"] instead of the SQL name. To stop inheritance, use { role: "app", inherit: false } on PostgreSQL 16 and later, or run alter role ${login} noinherit on PostgreSQL 15 (the login then inherits from no role).`,
        );
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  120_000,
);
