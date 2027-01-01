/**
 * `inherit: false` by server major. PostgreSQL 15 has no `INHERIT` grant option, so `okm roles apply`
 * sets the role `NOINHERIT` when every membership says `inherit: false`, and refuses every other use
 * of options. The same rights hold on 15 and 16. `okm check` gives fixes that work on the target.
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
import { applyRoles, roleStatus, setRolePassword } from "../src/tooling/migrate/roles-cmd.js";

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

type Sql = ReturnType<typeof openPostgres>;

/** What the console role can do: read through inheritance, and read after `set role`. */
async function rights(
  sql: Sql,
  names: Context["names"],
): Promise<{ readonly inherited: boolean; readonly asApp: boolean }> {
  const rows = await sql<{ inherited: boolean; member: boolean }[]>`
    select has_table_privilege(${names.console}, 'plain', 'SELECT') as inherited,
           pg_has_role(${names.console}, ${names.app}, 'MEMBER') as member`;
  let asApp = false;
  if (rows[0]?.member === true) {
    await sql.begin(async (tx) => {
      // `set role` is checked against the session user, so the session has to be the console role.
      await tx.unsafe(`set local session authorization ${quoteIdent(names.console)}`);
      await tx.unsafe(`set local role ${quoteIdent(names.app)}`);
      await tx.unsafe("select * from plain");
      asApp = true;
    });
  }
  return { inherited: rows[0]?.inherited === true, asApp };
}

async function plainTable(sql: Sql): Promise<void> {
  await sql.unsafe("create table plain (id int)");
}

const NOT_INHERITED = { inherited: false, asApp: true };

postgresTest(
  gate,
  "inherit: false gives the same rights on 15 and 16, and a second apply is quiet",
  async () => {
    await withRoles(async ({ sql, env, major, names }) => {
      await plainTable(sql);
      const declared = config(names, { role: "app", inherit: false });
      const first = await applyRoles(declared, env, {}, false);
      expect(first).toContain(`created ${names.console}`);
      expect(first).not.toContain("noinherit");
      await sql.unsafe(`grant select on plain to ${quoteIdent(names.app)}`);
      expect(await rights(sql, names)).toEqual(NOT_INHERITED);
      const again = await applyRoles(declared, env, {}, false);
      expect(again).not.toMatch(/noinherit|membership|login/);
      expect(await rights(sql, names)).toEqual(NOT_INHERITED);
      const status = await roleStatus(declared, process.env[env] ?? "");
      const row = status.rows.find((item) => item.name === names.console);
      expect(row?.membershipOptions).toEqual([
        { role: names.app, inherit: false, set: true, admin: false },
      ]);
      const attribute = await sql<{ i: boolean }[]>`
        select rolinherit as i from pg_roles where rolname = ${names.console}`;
      expect(attribute[0]?.i).toBe(major >= 16);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a role that inherits and holds the membership stops inheriting",
  async () => {
    await withRoles(async ({ sql, env, major, names }) => {
      await plainTable(sql);
      await applyRoles(config(names, "app"), env, {}, false);
      await sql.unsafe(`grant select on plain to ${quoteIdent(names.app)}`);
      expect((await rights(sql, names)).inherited).toBe(true);
      const declared = config(names, { role: "app", inherit: false });
      const out = await applyRoles(declared, env, {}, false);
      expect(out).toContain(
        major >= 16
          ? `membership ${names.console} in ${names.app}`
          : `noinherit ${names.console}: `,
      );
      expect(await rights(sql, names)).toEqual(NOT_INHERITED);
      expect(await applyRoles(declared, env, {}, false)).not.toMatch(/noinherit|membership/);
    });
  },
  120_000,
);

/** A `CREATEROLE` login that is not a superuser and can reach the isolated database. */
async function withAdmin(
  context: Context,
  body: (adminEnv: string, asAdmin: Sql) => Promise<void>,
): Promise<void> {
  const { url, sql, env } = context;
  const admin = `okm_nh_adm_${env.slice(-8).toLowerCase()}`;
  const password = randomBytes(18).toString("base64url");
  const adminEnv = `${env}_ADMIN`;
  const next = new URL(url);
  next.username = admin;
  next.password = password;
  const database = next.pathname.slice(1);
  await sql.unsafe(`create role ${quoteIdent(admin)} login createrole password '${password}'`);
  await sql.unsafe(
    `grant connect, create on database ${quoteIdent(database)} to ${quoteIdent(admin)}`,
  );
  await sql.unsafe(
    `grant usage, create on schema public to ${quoteIdent(admin)} with grant option`,
  );
  const asAdmin = openPostgres(next.toString());
  try {
    process.env[adminEnv] = next.toString();
    await body(adminEnv, asAdmin);
  } finally {
    delete process.env[adminEnv];
    await asAdmin.end({ timeout: 5 });
    // Roles the admin created depend on it from 16, so they go first.
    await sql.unsafe(`revoke all on schema public from ${quoteIdent(admin)} cascade`);
    await sql.unsafe(`revoke all on database ${quoteIdent(database)} from ${quoteIdent(admin)}`);
    for (const name of [context.names.console, context.names.app, context.names.migration]) {
      await sql.unsafe(`drop owned by ${quoteIdent(name)}`).catch(() => undefined);
      await sql.unsafe(`drop role if exists ${quoteIdent(name)}`);
    }
    await sql.unsafe(`drop owned by ${quoteIdent(admin)}`);
    await sql.unsafe(`drop role ${quoteIdent(admin)}`);
  }
}

postgresTest(
  gate,
  "a CREATEROLE admin applies inherit: false to new roles and to existing ones",
  async () => {
    await withRoles(async (context) => {
      const { sql, names } = context;
      await plainTable(sql);
      await withAdmin(context, async (adminEnv, asAdmin) => {
        const declared = config(names, { role: "app", inherit: false });
        const limited = {
          ...declared,
          roles: {
            ...declared.roles,
            console: { ...declared.roles?.console, connectionLimit: 3 },
          },
        } as MigrateConfig;
        const first = await applyRoles(limited, adminEnv, {}, false);
        expect(first).toContain(`created ${names.console}`);
        await sql.unsafe(`grant select on plain to ${quoteIdent(names.app)}`);
        expect(await rights(sql, names)).toEqual(NOT_INHERITED);
        // The same admin on roles that exist: the membership is gone and the role inherits again.
        await asAdmin.unsafe(`revoke ${quoteIdent(names.app)} from ${quoteIdent(names.console)}`);
        await asAdmin.unsafe(`alter role ${quoteIdent(names.console)} inherit`);
        const second = await applyRoles(limited, adminEnv, {}, false);
        expect(second).toContain(`exists ${names.console}`);
        expect(await rights(sql, names)).toEqual(NOT_INHERITED);
      });
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a NOLOGIN role with env logs in after apply and set-password, and one without env is left",
  async () => {
    await withRoles(async (context) => {
      const { url, sql, env, names } = context;
      const roleEnv = `${env}_ROLE`;
      const password = randomBytes(24).toString("base64url");
      const next = new URL(url);
      next.username = names.console;
      next.password = password;
      await withAdmin(context, async (adminEnv, asAdmin) => {
        try {
          process.env[roleEnv] = next.toString();
          await asAdmin.unsafe(`create role ${quoteIdent(names.console)} nologin`);
          await asAdmin.unsafe(`create role ${quoteIdent(names.app)} nologin`);
          const declared = {
            schema: "./schema.ts",
            roles: {
              migration: { name: names.migration },
              app: { name: names.app },
              console: { name: names.console, env: roleEnv },
            },
          } as unknown as MigrateConfig;
          const before = await roleStatus(declared, url);
          expect(before.rows.find((row) => row.name === names.console)?.login).toBe("nologin");
          const out = await applyRoles(declared, adminEnv, {}, false);
          expect(out).toContain(
            `login ${names.console}: was NOLOGIN, now LOGIN. If it has no password, run okm roles set-password console --admin-env ${adminEnv}`,
          );
          expect(out).not.toContain(password);
          await setRolePassword(declared, "console", adminEnv, {}, false);
          const login = openPostgres(process.env[roleEnv] ?? "");
          try {
            await login`select 1`;
          } finally {
            await login.end({ timeout: 5 });
          }
          expect(await applyRoles(declared, adminEnv, {}, false)).not.toContain("NOLOGIN");
          const app = await sql<{ c: boolean }[]>`
            select rolcanlogin as c from pg_roles where rolname = ${names.app}`;
          expect(app[0]?.c).toBe(false);
        } finally {
          delete process.env[roleEnv];
        }
      });
    });
  },
  120_000,
);

postgresTest(
  gate,
  "on 15 every other use of inherit: false refuses and changes nothing",
  async () => {
    await withRoles(async (context) => {
      const { url, sql, env, major, names } = context;
      if (major >= 16) return;
      const off = { role: "app", inherit: false };
      const refused = async (declared: MigrateConfig): Promise<OkmError> => {
        try {
          await applyRoles(declared, env, {}, false);
        } catch (error) {
          expect((error as OkmError).code).toBe("OKM1914");
          return error as OkmError;
        }
        throw new Error("roles apply did not refuse");
      };
      const roles = async (): Promise<unknown[]> => [
        ...(await sql`
          select rolname, rolinherit, rolcanlogin from pg_roles
          where rolname in (${names.migration}, ${names.app}, ${names.console}) order by 1`),
      ];
      const members = (list: unknown[]): MigrateConfig =>
        ({
          schema: "./schema.ts",
          roles: {
            migration: { name: names.migration },
            app: { name: names.app },
            console: { name: names.console, memberOf: list },
          },
        }) as unknown as MigrateConfig;

      for (const list of [
        [off, "pg_monitor"],
        [{ ...off, set: false }],
        [{ ...off, admin: true }],
        [{ role: "app", inherit: true }],
      ]) {
        const error = await refused(members(list));
        expect(error.fix?.summary).toContain(
          "inherit: false must be on every membership of the role",
        );
        expect(await roles()).toEqual([]);
      }

      // An existing role with a membership nothing declares. The two missing roles stay missing.
      await sql.unsafe(`create role ${quoteIdent(names.console)} nologin`);
      await sql.unsafe(`grant pg_monitor to ${quoteIdent(names.console)}`);
      const untouched = await roles();
      const undeclared = await refused(members([off]));
      expect(undeclared.message).toContain("is a member of pg_monitor");
      expect(undeclared.fix?.summary).toBe(
        `Declare { role: "pg_monitor", inherit: false } in roles.console.memberOf, or run revoke "pg_monitor" from "${names.console}".`,
      );
      expect(await roles()).toEqual(untouched);

      await sql.unsafe(`revoke pg_monitor from ${quoteIdent(names.console)}`);
      const database = new URL(url).pathname.slice(1);
      await sql.unsafe(
        `alter database ${quoteIdent(database)} owner to ${quoteIdent(names.console)}`,
      );
      try {
        const owner = await refused(members([off]));
        expect(owner.message).toContain(`owns database ${database}`);
        expect(owner.fix?.summary).toContain(`alter database ${quoteIdent(database)} owner to`);
        expect(await roles()).toEqual(untouched);
      } finally {
        await sql.unsafe(`alter database ${quoteIdent(database)} owner to current_user`);
      }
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
            : "Use memberOf { inherit: false } on every membership of the role, or drop the key from grants. On PostgreSQL 15, okm roles apply then sets the role NOINHERIT.";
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
        const live = await refusal(false);
        expect(live.code).toBe("OKM1910");
        const fix =
          'Write memberOf: ["app"] (or { role: "app", inherit: false }) instead of the SQL name.';
        const on15 = `${fix} On PostgreSQL 15, inherit: false must be on every membership of the role.`;
        expect(live.fix?.summary).toBe(major >= 16 ? fix : on15);
        expect((await refusal(true)).fix?.summary).toBe(on15);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  120_000,
);
