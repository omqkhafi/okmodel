/**
 * Roles and grants on Postgres.
 *
 * The application role is not the owner. Objects created later by raw SQL are
 * not granted. A missing role stops apply before any statement.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect } from "bun:test";
import type { Sql } from "postgres";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash, parseCatalog } from "../src/contracts/catalog/document.js";
import { OkmError } from "../src/contracts/error.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { introspectSchema, type CatalogQuery } from "../src/dialects/pg/introspect.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { rememberGrants } from "../src/dialects/pg/role/grant-slot.js";
import { attachRoles } from "../src/dialects/pg/role/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { CHECK_REPLAY_LIMIT } from "../src/tooling/migrate/check.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { applyTarget } from "../src/tooling/migrate/apply.js";
import { run } from "../src/tooling/migrate/commands.js";
import { planMigration } from "../src/tooling/migrate/plan.js";

const gate = await loadPostgresGate();

// The grant slot is process-wide: clear what this file remembered so a later file that
// builds a schema in the same run attaches no namespace grants it never declared.
afterAll(() => {
  rememberGrants("namespace", "public", "public", {});
});
const root = repoRoot();

const TASKS = [
  `const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });`,
  "export const app = schema({ tables: [tasks] });",
].join("\n");

const IS_OPEN = [
  `const tasks = table("tasks", { id: t.identity(), status: t.text() });`,
  `const isOpen = fn("is_open", { arguments: [{ name: "status", type: t.text() }], returns: t.boolean(), language: "sql", volatility: "immutable", body: sql\`select status <> 'done'\` });`,
  "export const app = schema({ tables: [tasks], functions: [isOpen] });",
].join("\n");

postgresTest(
  gate,
  "declared grants reach the planned table and later objects stay denied",
  async () => {
    const mig = roleName("mig");
    const app = roleName("app");
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create role ${quoteIdent(mig)} nologin`);
      await sql.unsafe(`grant create, usage on schema public to ${quoteIdent(mig)}`);
      await sql.unsafe(
        `create role ${quoteIdent(app)} login password 'secret' nosuperuser nocreatedb nocreaterole`,
      );
      const tasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });
      const source = schema({ tables: [tasks] }).catalog;
      rememberGrants("namespace", "public", "public", { migration: ["usage", "create"] });
      const declared = attachRoles(source, {
        migration: { name: mig },
        app: { name: app },
      });
      const report = await applyTarget({
        url: database.url,
        target: "default",
        protected: false,
        migrationRole: mig,
        migrations: [
          {
            id: "0001_roles",
            catalogHash: "roles",
            steps: planMigration({ before: catalog([]), after: declared, name: "roles" }).steps,
          },
        ],
      });
      expect(report.setRole).toBe(mig);
      const owner = await sql<{ tableowner: string }[]>`
        select tableowner from pg_tables where tablename = 'tasks'
      `;
      expect(owner[0]?.tableowner).toBe(mig);

      const live = await introspectSchema(queryOf(sql), "public", "public", {
        managedRoles: [mig],
      });
      const second = await introspectSchema(queryOf(sql), "public", "public", {
        managedRoles: [mig],
      });
      expect(planMigration({ before: live, after: second, name: "again" }).steps).toEqual([]);
      const privilegeDrift = planMigration({ before: live, after: declared, name: "declared" })
        .steps.map((step) => step.sql)
        .filter((statement) =>
          /role|grant|revoke|default privileges|okm_meta|okm_history/i.test(statement),
        );
      expect(privilegeDrift).toEqual([]);

      await sql.unsafe(`set role ${quoteIdent(mig)}`);
      await sql.unsafe(`create table later (id text primary key, title text)`);
      await sql.unsafe(`create view later_v as select id, title from later`);
      await sql.unsafe(
        `create function later_f() returns text language sql as $$ select 'ok'::text $$`,
      );
      await sql.unsafe(`reset role`);

      await sql.unsafe(`drop table if exists okm_meta, okm_history`);
      const appUrl = urlAs(database.url, app, "secret");
      const clientTasks = table("tasks", { id: t.text().primaryKey(), title: t.text() });
      const db = connect(appUrl, { schema: schema({ tables: [clientTasks] }), max: 1 });
      try {
        await db.connected;
        await db.tasks.insert({ id: "1", title: "a" });
        const found = await db.tasks.find({ limit: 1 });
        expect(found[0]?.title).toBe("a");
      } finally {
        await db.close();
      }
      await sql.unsafe(`set role ${quoteIdent(app)}`);
      const written = await sql<{ title: string }[]>`select title from tasks where id = '1'`;
      expect(written[0]?.title).toBe("a");
      let denied = 0;
      for (const statement of [
        "select title from later_v",
        "insert into later (id, title) values ('2', 'b')",
        "select later_f()",
      ]) {
        try {
          await sql.unsafe(statement);
        } catch {
          denied += 1;
        }
      }
      expect(denied).toBe(2);
      const marked = await sql<{ later_f: string }[]>`select later_f() as later_f`;
      expect(marked[0]?.later_f).toBe("ok");
      await sql.unsafe(`reset role`);
      await sql.unsafe(`create table secret (id text)`);
      await sql.unsafe(`set role ${quoteIdent(app)}`);
      let secretDenied = false;
      try {
        await sql.unsafe(`select * from secret`);
      } catch (error) {
        secretDenied = error instanceof Error;
      }
      expect(secretDenied).toBe(true);
      await sql.unsafe(`reset role`);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles([mig, app]);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "okm doctor reports a missing external role and a missing privilege",
  async () => {
    const mig = roleName("mig");
    const missing = roleName("missing");
    const app = roleName("app");
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create role ${quoteIdent(mig)} nologin`);
      const missingDir = project(root, database.url, {
        migration: mig,
        app: missing,
      });
      try {
        let missingRole: unknown;
        try {
          await run(["doctor"], { cwd: missingDir });
        } catch (caught) {
          missingRole = caught;
        }
        expect(missingRole).toBeInstanceOf(Error);
        expect(missingRole instanceof Error ? missingRole.message : "").toMatch(/does not exist/);
      } finally {
        rmSync(missingDir, { recursive: true, force: true });
      }

      await sql.unsafe(`create role ${quoteIdent(app)} nologin`);
      await sql.unsafe(`create table tasks (id text primary key, title text)`);
      const privilegeDir = project(root, database.url, { migration: mig, app });
      try {
        let caught: unknown;
        try {
          await run(["doctor"], { cwd: privilegeDir });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(OkmError);
        expect((caught as OkmError).code).toBe("OKM1825");
      } finally {
        rmSync(privilegeDir, { recursive: true, force: true });
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles([mig, app, missing]);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a missing role blocks apply before any statement",
  async () => {
    const limited = roleName("limited");
    const mig = roleName("mig");
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      const databaseName = new URL(database.url).pathname.slice(1);
      await sql.unsafe(
        `create role ${quoteIdent(limited)} login password 'secret' nosuperuser nocreatedb nocreaterole`,
      );
      await sql.unsafe(
        `grant connect on database ${quoteIdent(databaseName)} to ${quoteIdent(limited)}`,
      );
      const declared = attachRoles(
        schema({ tables: [table("tasks", { id: t.text().primaryKey() })] }).catalog,
        {
          migration: { name: mig },
          app: { name: limited },
        },
      );
      let caught: unknown;
      try {
        await applyTarget({
          url: database.url,
          target: "default",
          protected: false,
          migrationRole: mig,
          roles: { migration: { name: mig }, app: { name: limited } },
          migrations: [
            {
              id: "0001_roles",
              catalogHash: "roles",
              steps: planMigration({ before: catalog([]), after: declared, name: "roles" }).steps,
            },
          ],
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OkmError);
      expect((caught as OkmError).code).toBe("OKM1911");
      expect((caught as OkmError).message).toContain("okm roles apply");
      const roles = await sql<
        { rolname: string }[]
      >`select rolname from pg_roles where rolname = ${mig}`;
      expect(roles.length).toBe(0);
      const tables = await sql<{ tablename: string }[]>`
        select tablename from pg_tables where tablename in ('tasks', 'okm_meta')
      `;
      expect(tables.length).toBe(0);
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles([limited, mig]);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "okm doctor reports a missing EXECUTE on a function with a named argument",
  async () => {
    const app = roleName("app");
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-roles-"));
    try {
      await sql.unsafe(`create role ${quoteIdent(app)} nologin`);
      await sql.unsafe(
        `create function is_open(status text) returns boolean language sql immutable as $$ select status <> 'done' $$`,
      );
      await sql.unsafe(`revoke execute on function is_open(text) from public`);
      writeProject(
        cwd,
        database.url,
        { app },
        [
          `const isOpen = fn("is_open", { arguments: [{ name: "status", type: t.text() }], returns: t.boolean(), language: "sql", volatility: "immutable", body: sql\`select status <> 'done'\` });`,
          "export const app = schema({ tables: [], functions: [isOpen] });",
        ].join("\n"),
      );
      const error = await rejected(["doctor"], cwd);
      expect(error.code).toBe("OKM1825");
      expect(error.message).toContain("EXECUTE on public.is_open");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles([app]);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a function grant with a named argument has no drift",
  async () => {
    await withRolesProject(IS_OPEN, async ({ cwd }) => {
      await output(["generate", "init"], cwd);
      await output(["migrate", "apply"], cwd);
      expect(await output(["check"], cwd)).toBe("ok\n");
      expect(await output(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
      expect(await output(["migrate", "verify", "--provision"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
    });
  },
  90_000,
);

postgresTest(
  gate,
  "migrate verify with roles leaves the target's privileges alone",
  async () => {
    await withRolesProject(TASKS, async ({ cwd, sql }) => {
      await output(["generate", "init"], cwd);
      const before = await targetAcl(sql);
      expect(await output(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
      expect(await targetAcl(sql)).toBe(before);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "migrate verify --provision with roles leaves the target's own objects alone",
  async () => {
    await withRolesProject(IS_OPEN, async ({ cwd, sql }) => {
      await output(["generate", "init"], cwd);
      await sql.unsafe(
        `create table tasks (id bigint generated by default as identity primary key, status text not null)`,
      );
      await sql.unsafe(
        `create function is_open(status text) returns boolean language sql immutable as $$ select status <> 'done' $$`,
      );
      const before = await targetAcl(sql);
      expect(await output(["migrate", "verify", "--provision"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
      expect(await targetAcl(sql)).toBe(before);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "connect needs no catalogDir after an apply with roles",
  async () => {
    await withRolesProject(TASKS, async ({ cwd, url }) => {
      await output(["generate", "init"], cwd);
      await output(["migrate", "apply"], cwd);
      await expectConnects(url);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "apply moves a pre-D208 roles hash to the startup hash, and leaves any other hash",
  async () => {
    await withRolesProject(
      TASKS,
      async ({ cwd, url, sql }) => {
        await output(["generate", "init"], cwd);
        await output(["migrate", "apply"], cwd);
        const stored = readFileSync(join(cwd, "migrations", "0001_init.catalog.json"), "utf8");
        const legacy = catalogHash(parseCatalog(stored));
        const startup = await storedHashes(sql);
        expect(startup.meta).not.toBe(legacy);

        const foreign = "f".repeat(64);
        await stamp(sql, foreign);
        expect(await output(["migrate", "apply"], cwd)).toBe("target default\nnothing to apply\n");
        expect(await storedHashes(sql)).toEqual({ meta: foreign, history: [foreign] });

        await stamp(sql, legacy);
        expect(await connectCode(url)).toBe("OKM1520");
        const refused = await rejected(["migrate", "apply"], cwd);
        expect(refused.code).toBe("OKM1850");
        expect(refused.message).toContain("history-repair");
        expect(await storedHashes(sql)).toEqual({ meta: legacy, history: [legacy] });

        expect(await output(["migrate", "apply", "--allow-protected"], cwd)).toBe(
          "target default\nrestamped 0001_init\nnothing to apply\n",
        );
        expect(await storedHashes(sql)).toEqual(startup);
        await expectConnects(url);
        expect(await output(["migrate", "apply"], cwd)).toBe("target default\nnothing to apply\n");
      },
      { protected: true },
    );
  },
  90_000,
);

postgresTest(
  gate,
  "guide roles flow from a superuser on a fresh database (B-30)",
  async () => {
    const migrate = roleName("mig");
    const app = roleName("app");
    const report = roleName("rpt");
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    const cwd = mkdtempSync(join(tmpdir(), "okm-roles-guide-"));
    try {
      await sql.unsafe(`create role ${quoteIdent(migrate)} nologin`);
      await sql.unsafe(`grant create, usage on schema public to ${quoteIdent(migrate)}`);
      await sql.unsafe(`alter schema public owner to ${quoteIdent(migrate)}`);
      await sql.unsafe(
        `create role ${quoteIdent(app)} login password 'secret' nosuperuser nocreatedb nocreaterole`,
      );
      await sql.unsafe(`create role ${quoteIdent(report)} nologin`);
      const source = (path: string): string => JSON.stringify(join(root, path));
      writeFileSync(
        join(cwd, "schema.ts"),
        [
          `import { schema, sql, table, t } from ${source("src/dialects/pg/index.ts")};`,
          `import { fn } from ${source("src/dialects/pg/fn/index.ts")};`,
          `const tasks = table("tasks", { id: t.identity(), title: t.text().hidden(), status: t.text() });`,
          `const isOpen = fn("is_open", { arguments: [{ name: "status", type: t.text() }], returns: t.boolean(), language: "sql", volatility: "immutable", body: sql\`select status <> 'done'\` });`,
          "export const app = schema({ tables: [tasks], functions: [isOpen] });",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(cwd, "okmodel.config.ts"),
        [
          `import { defineConfig } from ${source("src/tooling/migrate/index.ts")};`,
          "export default defineConfig({",
          '  schema: "./schema.ts",',
          '  migrations: "./migrations",',
          `  database: ${JSON.stringify(database.url)},`,
          "  roles: {",
          `    migration: { name: ${JSON.stringify(migrate)} },`,
          `    app: { name: ${JSON.stringify(app)} },`,
          `    reporting: { name: ${JSON.stringify(report)} },`,
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      await output(["generate", "init"], cwd);
      expect(await output(["migrate", "apply"], cwd)).toContain(`provisioned@`);
      expect(await output(["migrate", "verify"], cwd)).toBe(
        `ok 1 migrations\n${CHECK_REPLAY_LIMIT}\n`,
      );
      expect(await output(["check"], cwd)).toBe("ok\n");
      const pub = await sql<{ p: boolean }[]>`
        select has_function_privilege('public', 'is_open(text)', 'execute') as p
      `;
      expect(pub[0]?.p).toBe(true);
      const owner = await sql<{ n: string }[]>`
        select pg_get_userbyid(nspowner)::text as n
        from pg_namespace where nspname = 'public'
      `;
      expect(owner[0]?.n).toBe(migrate);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await sql.end({ timeout: 5 });
      await database.close();
      await dropRoles([migrate, app, report]);
    }
  },
  120_000,
);

postgresTest(
  gate,
  "databases provisioned at once with a missing managed role all apply, round after round",
  async () => {
    const app = roleName("app");
    const started = performance.now();
    try {
      for (let round = 0; round < 4; round += 1) {
        await dropRoles([app]);
        const admin = openPostgres();
        try {
          await admin.unsafe(`create role ${quoteIdent(app)} nologin`);
        } finally {
          await admin.end({ timeout: 5 });
        }
        const cwd = mkdtempSync(join(tmpdir(), "okm-roles-"));
        const databases = await Promise.all([
          createIsolatedDatabase(),
          createIsolatedDatabase(),
          createIsolatedDatabase(),
          createIsolatedDatabase(),
        ]);
        try {
          const [first, second, third, fourth] = databases.map((database) => database.url);
          if (!first || !second || !third || !fourth) throw new Error("four databases expected");
          const migration = decodeURIComponent(new URL(first).username);
          const declared = attachRoles(tasksSchema().catalog, {
            migration: { name: migration },
            app: { name: app },
          });
          const steps = planMigration({
            before: catalog([]),
            after: declared,
            name: "roles",
          }).steps;
          writeProject(cwd, third, { app }, TASKS);
          const config = join(cwd, "okmodel.config.ts");
          writeFileSync(
            config,
            readFileSync(config, "utf8").replace(
              `database: ${JSON.stringify(third)},`,
              `targets: { a: ${JSON.stringify(third)}, b: ${JSON.stringify(fourth)} },`,
            ),
          );
          await output(["generate", "init"], cwd);
          const applied = await Promise.all([
            ...[first, second].map(async (url) => {
              await applyTarget({
                url,
                target: "default",
                protected: false,
                migrationRole: migration,
                migrations: [{ id: "0001_roles", catalogHash: "roles", steps }],
              });
              return "provisioned@0001_init";
            }),
            output(["migrate", "apply", "--target", "a"], cwd),
            output(["migrate", "apply", "--target", "b"], cwd),
          ]);
          for (const text of applied) expect(text).toContain("provisioned@0001_init");
          for (const url of [first, second, third, fourth]) {
            const sql = openPostgres(url);
            try {
              const allowed = await sql<{ allowed: boolean }[]>`
                select has_table_privilege(${app}, 'tasks', 'select') as allowed
              `;
              expect(allowed[0]?.allowed).toBe(true);
            } finally {
              await sql.end({ timeout: 5 });
            }
          }
        } finally {
          rmSync(cwd, { recursive: true, force: true });
          await Promise.all(databases.map((database) => database.close()));
        }
      }
      expect(performance.now() - started).toBeLessThan(20_000);
    } finally {
      await dropRoles([app]);
    }
  },
  60_000,
);

postgresTest(
  gate,
  "an external role keeps its login when the config records an env",
  async () => {
    const app = roleName("app");
    const database = await createIsolatedDatabase();
    const holder = openPostgres();
    const watcher = openPostgres();
    try {
      const migration = decodeURIComponent(new URL(database.url).username);
      const declared = attachRoles(tasksSchema().catalog, {
        migration: { name: migration },
        app: { name: app },
      });
      const login = attachRoles(tasksSchema().catalog, {
        migration: { name: migration },
        app: { name: app, env: "APP_DATABASE_URL" },
      });
      const altered = planMigration({ before: declared, after: login, name: "login" }).steps;
      expect(altered.map((step) => step.sql).some((sql) => sql.startsWith("alter role"))).toBe(
        false,
      );

      await holder.unsafe(`create role ${quoteIdent(app)} nologin`);
      await applyTarget({
        url: database.url,
        target: "default",
        protected: false,
        migrationRole: migration,
        migrations: [
          {
            id: "0001_roles",
            catalogHash: "roles",
            steps: planMigration({ before: catalog([]), after: declared, name: "roles" }).steps,
          },
          { id: "0002_login", catalogHash: "login", steps: altered },
        ],
      });
      const rows = await watcher<{ rolcanlogin: boolean }[]>`
        select rolcanlogin from pg_roles where rolname = ${app}
      `;
      expect(rows[0]?.rolcanlogin).toBe(false);
    } finally {
      await holder.end({ timeout: 5 });
      await watcher.end({ timeout: 5 });
      await database.close();
      await dropRoles([app]);
    }
  },
  60_000,
);

function roleName(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

function urlAs(base: string, user: string, password: string): string {
  const url = new URL(base);
  url.username = user;
  url.password = password;
  return url.href;
}

function project(
  root: string,
  url: string,
  roles: { readonly migration: string; readonly app: string },
): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-roles-"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
      `export const app = schema({ tables: [table("tasks", { id: t.text().primaryKey(), title: t.text() })] });`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      `  database: ${JSON.stringify(url)},`,
      `  roles: { migration: { name: ${JSON.stringify(roles.migration)} }, app: { name: ${JSON.stringify(roles.app)} } },`,
      "});",
      "",
    ].join("\n"),
  );
  return cwd;
}

/**
 * Runs `body` in a project whose config manages one fresh app role.
 *
 * The migration role is the connecting user, so apply issues no `SET ROLE`.
 */
async function withRolesProject(
  schemaBody: string,
  body: (context: { cwd: string; url: string; sql: Sql }) => Promise<void>,
  options?: { readonly protected?: boolean },
): Promise<void> {
  const app = roleName("app");
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const cwd = mkdtempSync(join(tmpdir(), "okm-roles-"));
  try {
    await sql.unsafe(`create role ${quoteIdent(app)} nologin`);
    writeProject(cwd, database.url, { app }, schemaBody, options);
    await body({ cwd, url: database.url, sql });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    await sql.end({ timeout: 5 });
    await database.close();
    await dropRoles([app]);
  }
}

function writeProject(
  cwd: string,
  url: string,
  roles: { readonly app: string },
  schemaBody: string,
  options?: { readonly protected?: boolean },
): void {
  const source = (path: string): string => JSON.stringify(join(root, path));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { schema, sql, table, t } from ${source("src/dialects/pg/index.ts")};`,
      `import { fn } from ${source("src/dialects/pg/fn/index.ts")};`,
      schemaBody,
      "",
    ].join("\n"),
  );
  const migration = decodeURIComponent(new URL(url).username);
  const database =
    options?.protected === true
      ? `{ url: ${JSON.stringify(url)}, protected: true }`
      : JSON.stringify(url);
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${source("src/tooling/migrate/index.ts")};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${database},`,
      `  roles: { migration: { name: ${JSON.stringify(migration)} }, app: { name: ${JSON.stringify(roles.app)} } },`,
      "});",
      "",
    ].join("\n"),
  );
}

async function output(argv: readonly string[], cwd: string): Promise<string> {
  const lines: string[] = [];
  await run(argv, { cwd, stdout: (text) => lines.push(text) });
  return lines.join("");
}

async function rejected(argv: readonly string[], cwd: string): Promise<OkmError> {
  try {
    await run(argv, { cwd, stdout: () => {} });
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error(`${argv.join(" ")} should have failed`);
}

/** Every ACL in `public`, the schema's own, and every default privilege, one per line. */
async function targetAcl(sql: Sql): Promise<string> {
  const rows = await sql<{ entry: string }[]>`
    select 'relation ' || c.relname::text || ' ' || coalesce(c.relacl::text, '') as entry
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
    union all
    select 'function ' || p.proname::text || ' ' || coalesce(p.proacl::text, '')
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
    union all
    select 'schema public ' || coalesce(nspacl::text, '') from pg_namespace where nspname = 'public'
    union all
    select 'default ' || coalesce(n.nspname::text, '') || ' ' || d.defaclobjtype::text || ' ' || d.defaclacl::text
      from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
    order by 1
  `;
  return rows.map((row) => row.entry).join("\n");
}

async function storedHashes(sql: Sql): Promise<{ meta: string; history: string[] }> {
  const meta = await sql<
    { catalog_hash: string }[]
  >`select catalog_hash from okm_meta where id = 'head'`;
  const history = await sql<{ catalog_hash: string }[]>`
    select catalog_hash from okm_history order by migration_id, step_index
  `;
  return { meta: meta[0]?.catalog_hash ?? "", history: history.map((row) => row.catalog_hash) };
}

async function stamp(sql: Sql, hash: string): Promise<void> {
  await sql`update okm_meta set catalog_hash = ${hash} where id = 'head'`;
  await sql`update okm_history set catalog_hash = ${hash}`;
}

function tasksSchema() {
  return schema({ tables: [table("tasks", { id: t.text().primaryKey(), title: t.text() })] });
}

async function connectCode(url: string): Promise<string> {
  const db = connect(url, { schema: tasksSchema(), max: 1 });
  try {
    await db.tasks.find({ limit: 1 });
    return "connected";
  } catch (error) {
    return error instanceof OkmError ? error.code : String(error);
  } finally {
    await db.close();
  }
}

async function expectConnects(url: string): Promise<void> {
  expect(await connectCode(url)).toBe("connected");
}

async function dropRoles(names: readonly string[]): Promise<void> {
  const admin = openPostgres();
  try {
    for (const name of names) await admin.unsafe(`drop role if exists ${quoteIdent(name)}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

function queryOf(sql: Sql): CatalogQuery {
  return {
    async query(text, params) {
      const rows = await sql.unsafe(text, params === undefined ? undefined : [...params]);
      return rows.map((row) => {
        const copy: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) copy[key] = value;
        return copy;
      });
    },
  };
}
