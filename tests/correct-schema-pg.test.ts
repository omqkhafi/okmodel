/**
 * A correct schema settles: `okm check` is `ok` after it is applied, and nothing is left to do.
 *
 * Most cases are a spelling the server prints in another way. Where a case names no command, one
 * database is built by `generate` and `migrate apply`, and another by `push`.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { seedRows, withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** Runs one command and fails with its output when it does not exit 0. */
async function run(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  expect(ran.status, `okm ${argv.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

/** `okm check` is `ok`, and `generate` and `push` have nothing to do. */
async function settled(project: LoopProject): Promise<void> {
  expect(await run(project, "check")).toContain("ok");
  expect(await run(project, "generate", "again")).toContain("no changes");
  expect(await run(project, "push")).toContain("no changes");
}

/** Applies the schema with `migrate apply`, then with `push` on another database. */
async function settles(source: string, verify = false): Promise<void> {
  for (const first of [
    [
      ["generate", "init"],
      ["migrate", "apply"],
    ],
    [["push"], ["push"]],
  ]) {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source, async (project) => {
        let out = "";
        for (const argv of first) out = await run(project, ...argv);
        if (first[0]?.[0] === "generate") {
          await settled(project);
          if (verify) await run(project, "migrate", "verify");
        } else {
          expect(out).toContain("no changes");
          expect(await run(project, "check")).toContain("ok");
        }
      });
    } finally {
      await database.close();
    }
  }
}

function program(body: string, options: string): string {
  return `import { index, schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import { auditDdl } from "okmodel/event";
${body}
export default schema({ ${options} });
`;
}

const ENUM_DEFAULTS = [
  ["with its schema", 't.enum("mood", ["ok", "bad"]).default(sql`\'ok\'::"public"."mood"`)'],
  [
    "with its schema and no quotes",
    't.enum("mood", ["ok", "bad"]).default(sql`\'ok\'::public.mood`)',
  ],
  [
    "as an array",
    't.enum("mood", ["ok", "bad"]).array().default(sql`\'{ok}\'::"public"."mood"[]`)',
  ],
] as const;

for (const [title, column] of ENUM_DEFAULTS) {
  postgresTest(
    gate,
    `a default that names its enum ${title} settles`,
    async () => {
      await settles(
        program(`const d = table("d", { id: t.identity(), v: ${column} });`, "tables: [d]"),
        true,
      );
    },
    120_000,
  );
}

postgresTest(
  gate,
  "a default that casts its enum with CAST(... AS schema.type) settles",
  async () => {
    const column = 't.enum("mood", ["ok", "bad"]).default(sql`cast(\'ok\' as public.mood)`)';
    await settles(
      program(`const d = table("d", { id: t.identity(), v: ${column} });`, "tables: [d]"),
      true,
    );
  },
  120_000,
);

const DEFAULT_CLASSES = [
  ["text_ops on text", "t.text()", 'index(c.s.ops("text_ops"))'],
  ["text_ops on varchar", "t.varchar(20)", 'index(c.s.ops("text_ops"))'],
  ["int4_ops on integer", "t.integer()", 'index(c.s.ops("int4_ops").desc())'],
  ["jsonb_ops on a gin index", "t.jsonb()", 'index(c.s.ops("jsonb_ops")).using("gin")'],
  ["array_ops on a gin index", "t.text().array()", 'index(c.s.ops("array_ops")).using("gin")'],
  ["enum_ops on an enum", 't.enum("mood", ["ok"])', 'index(c.s.ops("enum_ops"))'],
] as const;

for (const [title, column, made] of DEFAULT_CLASSES) {
  postgresTest(
    gate,
    `an index that names its default operator class, ${title}, settles`,
    async () => {
      await settles(
        program(
          `const d = table("d", { id: t.identity(), s: ${column} }, { indexes: (c) => [${made}] });`,
          "tables: [d]",
        ),
      );
    },
    120_000,
  );
}

const ARGUMENTS = [
  "t.timestamp()",
  "t.timestamptz()",
  "t.time()",
  "t.timetz()",
  "t.varchar(20)",
  "t.char(3)",
  "t.integer()",
  "t.smallint()",
  "t.bigint()",
  "t.boolean()",
  "t.numeric()",
  "t.numeric(10, 2)",
  "t.double()",
  "t.real()",
  "t.timestamp().array()",
  "t.varchar(20).array()",
  "t.numeric(10, 2).array()",
] as const;

for (const type of ARGUMENTS) {
  postgresTest(
    gate,
    `a function with an argument of type ${type} settles`,
    async () => {
      await settles(
        program(
          `const since = fn("since", { arguments: [{ name: "at", type: ${type} }], returns: t.integer(), language: "sql", body: sql\`select 1\`, comment: "kept" });`,
          "tables: [], functions: [since]",
        ),
        true,
      );
    },
    120_000,
  );
}

/** Runs a body on an empty database with a project on `source`. */
async function onProject(
  source: string,
  body: (project: LoopProject, sql: ReturnType<typeof openPostgres>) => Promise<void>,
  setup: readonly string[] = [],
  config?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    if (setup.length > 0) await seedRows(database.url, setup);
    await withLoopProject(database.url, source, (project) => body(project, sql), config);
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
  }
}

/** The path of the generated migration whose file name holds `name`. */
function migrationPath(project: LoopProject, name: string): string {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory).find(
    (entry) => entry.includes(name) && entry.endsWith(".sql"),
  );
  return join(directory, file ?? `${name}.sql`);
}

function migration(project: LoopProject, name: string): string {
  return readFileSync(migrationPath(project, name), "utf8");
}

for (const [home, config] of [
  ["public", undefined],
  ["app", 'namespace: "app"'],
] as const) {
  postgresTest(
    gate,
    `verify reads a default and a domain check that name their enum in ${home}, and reports another default`,
    async () => {
      const type = `"${home}"."mood"`;
      const source = program(
        `const d = table("d", { id: t.identity(), v: t.enum("mood", ["ok", "bad"]).default(sql\`'ok'::${type}\`), w: t.domain("calm", t.text(), sql\`value <> ('bad'::${type})::text\`) });`,
        "tables: [d]",
      );
      await onProject(
        source,
        async (project) => {
          await run(project, "generate", "init");
          // Before apply only the scratch schema has the type.
          await run(project, "migrate", "verify");
          await run(project, "migrate", "apply");
          await settled(project);
          await run(project, "migrate", "verify");

          const path = migrationPath(project, "init");
          const text = readFileSync(path, "utf8");
          expect(text).toContain(`default 'ok'::${type}`);
          writeFileSync(path, text.replace(`default 'ok'::${type}`, `default 'bad'::${type}`));
          const verified = await project.run("migrate", "verify");
          expect(verified.status).not.toBe(0);
          expect(verified.out).toContain("OKM1547");
          expect(verified.out).toContain("set default 'ok'");
        },
        ["create schema if not exists app"],
        config,
      );
    },
    120_000,
  );
}

async function indexText(sql: ReturnType<typeof openPostgres>): Promise<string> {
  const rows = await sql.unsafe<{ text: string }[]>(
    "select string_agg(pg_get_indexdef(indexrelid), ';') as text from pg_index where indrelid = 'public.d'::regclass and not indisprimary",
  );
  return rows[0]?.text ?? "";
}

const indexed = (made: string, column = "t.text()"): string =>
  program(
    `const d = table("d", { id: t.identity(), s: ${column} }, { indexes: (c) => [${made}] });`,
    "tables: [d]",
  );

postgresTest(
  gate,
  "an operator class that is not the default is built, and removing it is a difference",
  async () => {
    await onProject(indexed('index(c.s.ops("text_pattern_ops"))'), async (project, sql) => {
      await run(project, "generate", "init");
      await run(project, "migrate", "apply");
      expect(await indexText(sql)).toContain("(s text_pattern_ops)");
      await settled(project);

      project.write(indexed("index(c.s)"));
      expect((await project.run("check")).status).not.toBe(0);
      await run(project, "generate", "plain");
      expect(migration(project, "plain")).toContain("create index");
      await run(project, "migrate", "apply");
      expect(await indexText(sql)).not.toContain("text_pattern_ops");
      await settled(project);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "a text class on citext is not the default class of citext, and stays named",
  async () => {
    const source = (made: string): string =>
      program(
        `const d = table("d", { id: t.identity(), s: t.citext() }, { indexes: (c) => [${made}] });`,
        'tables: [d], extensions: [extension("citext")]',
      ).replace("import {", 'import { extension } from "okmodel/ext";\nimport {');
    await onProject(source('index(c.s.ops("text_ops"))'), async (project, sql) => {
      await run(project, "push");
      expect(await indexText(sql)).toContain("text_ops");
      expect(await run(project, "check")).toContain("ok");
      project.write(source("index(c.s)"));
      expect((await project.run("check")).status).not.toBe(0);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "adding or removing the name of the default class builds nothing",
  async () => {
    await onProject(indexed("index(c.s)"), async (project) => {
      await run(project, "generate", "init");
      await run(project, "migrate", "apply");
      project.write(indexed('index(c.s.ops("text_ops"))'));
      expect(await run(project, "check")).toContain("ok");
      expect(await run(project, "push")).toContain("nothing to apply");
      project.write(indexed("index(c.s)"));
      expect(await run(project, "check")).toContain("ok");
      expect(await run(project, "push")).toContain("nothing to apply");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "two overloads whose types differ stay two functions",
  async () => {
    const since = (name: string, type: string): string =>
      `const ${name} = fn("since", { arguments: [{ name: "at", type: ${type} }], returns: t.integer(), language: "sql", body: sql\`select 1\` });`;
    const plain = since("plain", "t.timestamp()");
    const zoned = since("zoned", "t.timestamptz()");
    await onProject(
      program(`${plain}\n${zoned}`, "tables: [], functions: [plain, zoned]"),
      async (project, sql) => {
        await run(project, "generate", "init");
        await run(project, "migrate", "apply");
        await settled(project);
        await run(project, "migrate", "verify");
        const read = async (): Promise<string[]> =>
          (
            await sql.unsafe<{ text: string }[]>(
              "select pg_get_function_identity_arguments(oid) as text from pg_proc where proname = 'since'",
            )
          )
            .map((row) => row.text)
            .sort();
        expect(await read()).toEqual([
          "at timestamp with time zone",
          "at timestamp without time zone",
        ]);
        project.write(program(zoned, "tables: [], functions: [zoned]"));
        await run(project, "generate", "one", "--ack", "OKM1515=no caller");
        await run(project, "migrate", "apply");
        expect(await read()).toEqual(["at timestamp with time zone"]);
        await settled(project);
      },
    );
  },
  120_000,
);

const ROLES = `roles: {
    migration: { name: "okm_settle_migrator" },
    app: { name: "okm_settle_app" },
  }`;

// Creating an event trigger needs a superuser. Roles belong to the cluster, so each may exist.
const ROLE_SETUP = [
  "do $$ begin create role okm_settle_migrator superuser; exception when duplicate_object or unique_violation then null; end $$",
  "do $$ begin create role okm_settle_app; exception when duplicate_object or unique_violation then null; end $$",
  "alter schema public owner to okm_settle_migrator",
];

for (const first of ["generate", "push"]) {
  postgresTest(
    gate,
    `auditDdl() with roles that have no reporting settles through ${first}`,
    async () => {
      const source = program(
        "const audit = auditDdl();",
        "tables: [audit.transactions, audit.commands], triggers: [audit]",
      );
      await onProject(
        source,
        async (project, sql) => {
          if (first === "generate") {
            await run(project, "generate", "init");
            await run(project, "migrate", "apply");
            await settled(project);
          } else {
            await run(project, "push");
            expect(await run(project, "push")).toContain("no changes");
            expect(await run(project, "check")).toContain("ok");
          }
          const rows = await sql.unsafe<{ reads: boolean }[]>(
            "select has_table_privilege('okm_settle_app', 'audit.ddl_command', 'select') as reads",
          );
          expect(rows[0]?.reads).toBe(false);
        },
        ROLE_SETUP,
        ROLES,
      );
    },
    120_000,
  );
}

postgresTest(
  gate,
  "a function grant follows a type the server spells in another way",
  async () => {
    const source = program(
      'const since = fn("since", { arguments: [{ name: "at", type: t.timestamp() }, { name: "s", type: t.time().array() }, { name: "d", type: t.double() }], returns: t.integer(), language: "sql", body: sql`select 1` });',
      "tables: [], functions: [since]",
    );
    await onProject(
      source,
      async (project) => {
        await run(project, "generate", "init");
        await run(project, "migrate", "apply");
        await settled(project);
      },
      ROLE_SETUP,
      ROLES,
    );
  },
  120_000,
);

postgresTest(
  gate,
  "a failed push says to run okm push",
  async () => {
    const source = program(
      'const broken = fn("broken", { arguments: [], returns: t.integer(), language: "sql", body: sql`select missing_function()` });',
      "tables: [], functions: [broken]",
    );
    await onProject(source, async (project) => {
      const pushed = await project.run("push");
      expect(pushed.status).not.toBe(0);
      expect(pushed.out).toContain("run okm push again");
      expect(pushed.out).not.toContain("run apply again");
    });
  },
  120_000,
);
