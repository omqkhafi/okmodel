/**
 * The revoke OKModel writes for its own definer routine needs no `--allow-protected`.
 *
 * Every program goes through the CLI, and `proacl` says what PUBLIC holds at the end.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const views = JSON.stringify(join(root, "src/dialects/pg/view/index.ts"));
const functions = JSON.stringify(join(root, "src/dialects/pg/fn/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

type Sql = ReturnType<typeof openPostgres>;

type Project = {
  readonly dir: string;
  readonly url: string;
  readonly sql: Sql;
  /** Runs `okm` and fails the test with its output when it exits non-zero. */
  readonly must: (...argv: string[]) => Promise<string>;
  readonly run: (...argv: string[]) => ReturnType<typeof okm>;
  readonly write: (source: string) => void;
  readonly config: (database: string, extra?: string) => void;
};

async function withProject(body: (project: Project) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const dir = mkdtempSync(join(tmpdir(), "okm-public-grant-"));
  const run = (...argv: string[]) => okm(dir, argv, ENV);
  const config = (target: string, extra = ""): void =>
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", database: ${target}${extra} });\n`,
    );
  try {
    config(JSON.stringify(database.url));
    await body({
      dir,
      url: database.url,
      sql,
      run,
      config,
      write: (source) => writeFileSync(join(dir, "schema.ts"), source),
      must: async (...argv) => {
        const ran = await run(...argv);
        if (ran.code !== 0) throw new Error(`${argv.join(" ")}\n${ran.stderr}\n${ran.stdout}`);
        return ran.stdout;
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** Every routine outside the system schemas, with whether PUBLIC may run it. */
async function publicExecute(sql: Sql): Promise<Record<string, boolean>> {
  const rows = await sql.unsafe<{ name: string; open: boolean }[]>(
    `select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name,
       exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
               where a.grantee = 0 and a.privilege_type = 'EXECUTE') as open
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname not in ('pg_catalog', 'information_schema') order by 1`,
  );
  return Object.fromEntries(rows.map((row) => [row.name, row.open]));
}

function migrationFile(dir: string, name: string): string {
  const directory = join(dir, "migrations");
  const file = readdirSync(directory).find(
    (entry) => entry.includes(name) && entry.endsWith(".sql"),
  );
  return join(directory, file ?? `${name}.sql`);
}

/** Every routine shape the rule reads, each a definer unless `security` says otherwise. */
function schemaText(value: number, security: "definer" | "invoker" = "definer"): string {
  const common = `security: "${security}", searchPath: "pg_catalog"`;
  return `import { fn, trigger, triggerType } from ${functions};
import { schema, sql, t, table } from ${pg};
const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
const one = (name, args, extra = {}) =>
  fn(name, { arguments: args, returns: t.integer(), language: "sql", ${common}, body: sql\`select ${String(value)}\`, ...extra });
const touch = fn("touch", { returns: triggerType, language: "plpgsql", ${common}, dependsOn: [notes], body: sql\`begin perform ${String(value)}; return new; end\` });
export default schema({
  tables: [notes],
  functions: [
    one("up", [{ name: "x", type: t.text() }]),
    one("over", [{ name: "x", type: t.integer() }]),
    one("over", [{ name: "x", type: t.text() }, { name: "y", type: t.integer() }]),
    one("Needs Quotes", [{ name: "Big Arg", type: t.text() }]),
    one("elsewhere", [], { namespace: "app" }),
    touch,
    fn("sweep", { kind: "procedure", arguments: [{ name: "n", type: t.integer() }], language: "plpgsql", ${common}, dependsOn: [notes], body: sql\`begin perform ${String(value)}; end\` }),
  ],
  triggers: [trigger("notes_touch", { on: notes, timing: "before", events: ["update"], level: "row", calls: touch })],
});
`;
}

const EMPTY = `import { schema, t, table } from ${pg};
export default schema({ tables: [table("notes", { id: t.integer().primaryKey(), title: t.text() })] });
`;

const ROUTINES = 7;

async function expectClosed(project: Project): Promise<void> {
  const open = await publicExecute(project.sql);
  expect(Object.keys(open)).toHaveLength(ROUTINES);
  expect(Object.entries(open).filter(([, value]) => value)).toEqual([]);
}

async function expectSettled(project: Project): Promise<void> {
  await project.must("check");
  expect(await project.must("generate", "again")).toContain("no changes");
  await expectClosed(project);
}

async function added(project: Project): Promise<void> {
  project.write(EMPTY);
  await project.must("generate", "init");
  await project.must("migrate", "apply");
  project.write(schemaText(1));
  await project.must("generate", "add");
  await project.must("migrate", "apply");
}

postgresTest(
  gate,
  "a migration that adds definer routines, then one that replaces them, needs no flag",
  async () => {
    await withProject(async (project) => {
      await added(project);
      await expectSettled(project);
      project.write(schemaText(2));
      await project.must("generate", "body");
      expect(readFileSync(migrationFile(project.dir, "body"), "utf8")).toContain("revoke execute");
      await project.must("migrate", "apply");
      await expectSettled(project);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "push adds definer routines to a new database and replaces them",
  async () => {
    await withProject(async (project) => {
      project.write(schemaText(1));
      await project.must("push");
      await expectClosed(project);
      project.write(schemaText(2));
      await project.must("push");
      await expectClosed(project);
      await project.must("check");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "migrate apply provisions a new database with definer routines",
  async () => {
    await withProject(async (project) => {
      project.write(schemaText(1));
      await project.must("generate", "init");
      await project.must("migrate", "apply");
      await expectSettled(project);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "an invoker that becomes a definer loses PUBLIC without a flag",
  async () => {
    await withProject(async (project) => {
      project.write(schemaText(1, "invoker"));
      await project.must("generate", "init");
      await project.must("migrate", "apply");
      expect(Object.values(await publicExecute(project.sql))).toContain(true);
      project.write(schemaText(1));
      await project.must("generate", "definer");
      await project.must("migrate", "apply");
      await expectSettled(project);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "fleet apply adds definer routines to every database",
  async () => {
    await withProject(async (first) => {
      await withProject(async (second) => {
        first.config(
          JSON.stringify(first.url),
          `, fleet: { targets: ${JSON.stringify({ a: { url: first.url }, b: { url: second.url } })}, canary: 0 }`,
        );
        first.write(EMPTY);
        await first.must("generate", "init");
        await first.must("migrate", "apply", "--fleet");
        first.write(schemaText(1));
        await first.must("generate", "add");
        await first.must("migrate", "apply", "--fleet");
        await expectClosed(first);
        await expectClosed(second);
      });
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a resumed migration passes the revoke of a routine an applied step created",
  async () => {
    await withProject(async (project) => {
      project.write(EMPTY);
      await project.must("generate", "init");
      await project.must("migrate", "apply");
      await project.sql.unsafe("insert into notes values (1, 'a'), (2, 'a')");
      project.write(schemaText(1));
      await project.must("generate", "add");
      // A concurrent index between the creates and the last revoke commits the creates, then fails.
      const file = migrationFile(project.dir, "add");
      const text = readFileSync(file, "utf8");
      const revoke = text.lastIndexOf("\n\n-- ", text.lastIndexOf("revoke execute"));
      const index =
        "\n\n-- okm-allow OKM1529: the test fails this index on purpose\n-- class: expand\n-- kind: create-index\n-- action: ddl\n-- lock: SHARE UPDATE EXCLUSIVE\n-- transactional: false\ncreate unique index concurrently notes_title_once on public.notes (title);";
      writeFileSync(file, text.slice(0, revoke) + index + text.slice(revoke));
      const failed = await project.run("migrate", "apply");
      expect(failed.code).not.toBe(0);
      expect(failed.stderr).not.toContain("OKM1850");
      await project.sql.unsafe("update notes set title = 'b' where id = 2");
      await project.sql.unsafe("drop index if exists notes_title_once");
      await project.must("migrate", "apply");
      await expectClosed(project);
    });
  },
  120_000,
);

/**
 * The next migration with one hand-written step added, applied without the flag. It adds a table,
 * so it has a step of its own, and a refused file is removed.
 */
async function applyHandWritten(
  project: Project,
  name: string,
  statement: string,
): Promise<{ readonly code: number; readonly stderr: string }> {
  project.write(
    schemaText(1).replace(
      "tables: [notes]",
      `tables: [notes, table("${name}", { id: t.integer() })]`,
    ),
  );
  await project.must("generate", name);
  const file = migrationFile(project.dir, name);
  // A `do` block has a lint finding of its own, which is not the guard under test.
  const allow = statement.startsWith("do ")
    ? "-- okm-allow OKM1542: the test runs this block\n"
    : "";
  const step = `${allow}-- class: expand\n-- kind: raw-sql\n-- action: ddl\n-- lock: ACCESS EXCLUSIVE\n-- transactional: true\n${statement};\n`;
  writeFileSync(file, `${readFileSync(file, "utf8")}\n${step}`);
  const ran = await project.run("migrate", "apply");
  if (ran.code !== 0) {
    const directory = join(project.dir, "migrations");
    for (const entry of readdirSync(directory)) {
      if (entry.includes(name)) rmSync(join(directory, entry), { recursive: true });
    }
  }
  return ran;
}

const MATVIEW = `import { schema, sql, table, t } from ${pg};
import { materializedView } from ${views};
const notes = table("notes", { id: t.integer().primaryKey(), title: t.text() });
export default schema({
  minPostgres: 15,
  tables: [notes],
  views: [
    materializedView("note_titles", { tables: [notes] }, (q) =>
      q.sql({ columns: [{ name: "title", type: t.text() }], query: sql\`select title from notes\` }),
    ),
  ],
});
`;

postgresTest(
  gate,
  "the refresh helper of a materialized view is made and closed to PUBLIC without a flag",
  async () => {
    await withProject(async (project) => {
      for (const role of ["migrator superuser", "app", "second_app"]) {
        await project.sql.unsafe(`create role okm_pg_${role}`).catch(() => undefined);
      }
      await project.sql.unsafe("alter schema public owner to okm_pg_migrator");
      const roles = (app: string): void =>
        project.config(
          JSON.stringify(project.url),
          `, roles: { migration: { name: "okm_pg_migrator" }, app: { name: "${app}" } }`,
        );
      roles("okm_pg_app");
      project.write(MATVIEW);
      await project.must("push");
      expect(await publicExecute(project.sql)).toEqual({
        "public.okm_refresh_note_titles()": false,
      });
      // A new app role is granted the helper that already exists: nothing to take from PUBLIC.
      roles("okm_pg_second_app");
      await project.must("push");
      await project.must("check");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a default privilege that takes EXECUTE from PUBLIC needs no flag",
  async () => {
    await withProject(async (project) => {
      await added(project);
      const statement =
        "alter default privileges for role current_user in schema public revoke execute on functions from public";
      const role = (await project.sql`select current_user as name`)[0]?.name as string;
      const ran = await applyHandWritten(
        project,
        "defaults",
        statement.replace("current_user", `"${role}"`),
      );
      expect(ran.stderr).not.toContain("OKM1850");
      expect(ran.code).toBe(0);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a hand-written grant to PUBLIC, and a revoke on an older routine, are still refused",
  async () => {
    await withProject(async (project) => {
      await added(project);
      expect(
        (
          await applyHandWritten(
            project,
            "opened",
            'grant execute on function "public"."up"(text) to public',
          )
        ).stderr,
      ).toContain('grants a privilege on function "public"."up"(text) to PUBLIC');
      // PostgreSQL reads the quoted name as PUBLIC too.
      const quoted = await applyHandWritten(
        project,
        "opened_quoted",
        'grant execute on function "public"."up"(text) to "public"',
      );
      expect(quoted.code).not.toBe(0);
      expect(quoted.stderr).toContain("OKM1850");
      await expectClosed(project);
      expect(
        (
          await applyHandWritten(
            project,
            "closed",
            'revoke execute on function "public"."up"(text) from public',
          )
        ).stderr,
      ).toContain('revokes a privilege on function "public"."up"(text) from PUBLIC');
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a protected target still refuses the revoke its protection refuses",
  async () => {
    await withProject(async (project) => {
      project.write(EMPTY);
      await project.must("generate", "init");
      await project.must("migrate", "apply");
      project.write(schemaText(1));
      await project.must("generate", "add");
      project.config(`{ url: ${JSON.stringify(project.url)}, protected: true }`);
      const ran = await project.run("migrate", "apply");
      expect(ran.stderr).toContain("OKM1850");
      expect(ran.stderr).toContain("protected");
      expect(await publicExecute(project.sql)).toEqual({});
    });
  },
  120_000,
);

/** PUBLIC as a `U&"..."` name. PostgreSQL reads each as `"public"`. */
const HIDDEN = ['U&"p\\0075blic"', "U&\"p!0075blic\" uescape '!'"] as const;

postgresTest(
  gate,
  'a grant or a revoke to PUBLIC written as a U&"..." name is OKM1850, and the table stays closed',
  async () => {
    await withProject(async (project) => {
      await added(project);
      await project.sql.unsafe("create table inv (id integer)");
      // Apply stops at the first refused file, so each statement gets a file that is removed.
      let at = 0;
      for (const role of HIDDEN) {
        const shapes = [
          `grant select on "public"."inv" to ${role}`,
          `revoke select on "public"."inv" from ${role}`,
          `do $$ begin grant select on inv to ${role}; end $$`,
          `do $$ begin revoke select on inv from ${role}; end $$`,
          `alter default privileges in schema public grant select on tables to ${role}`,
          `alter default privileges in schema public revoke select on tables from ${role}`,
        ];
        for (const statement of shapes) {
          const ran = await applyHandWritten(project, `hidden_${String(at++)}`, statement);
          expect(ran.code, statement).not.toBe(0);
          expect(ran.stderr, statement).toContain("OKM1850");
        }
      }
      const open = await project.sql.unsafe<{ open: boolean }[]>(
        "select has_table_privilege('public', 'inv', 'select') as open",
      );
      expect(open[0]?.open).toBe(false);
      // Roles whose names only look like PUBLIC are granted without the flag.
      const suffix = crypto.randomUUID().slice(0, 8);
      const names = [`publicx_${suffix}`, "PUBLIC"];
      await project.sql.unsafe(`create role "${names[0] ?? ""}"`);
      await project.sql.unsafe('create role "PUBLIC"').catch(() => undefined);
      try {
        // One file: an applied table stays, so a second would read as a rename.
        const ran = await applyHandWritten(
          project,
          "named",
          `grant select on "public"."inv" to "${names[0] ?? ""}", "PUBLIC", U&"PU\\0042LIC"`,
        );
        expect(ran.stderr).not.toContain("OKM1850");
        expect(ran.code, ran.stderr).toBe(0);
      } finally {
        await project.sql.unsafe("drop table inv");
        await project.sql.unsafe(`drop role if exists "${names[0] ?? ""}"`);
        await project.sql.unsafe('drop role if exists "PUBLIC"').catch(() => undefined);
      }
    });
  },
  240_000,
);
