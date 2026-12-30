/**
 * A function with a grant or a comment is found by its argument types as the server knows them.
 *
 * The schema writes `varchar(20)` and `timestamp`. The server prints `character varying` and
 * `timestamp without time zone`. Each case runs the CLI on its own database.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { seedRows, withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const tag = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
const MIGRATOR = `okm_types_mig_${tag}`;
const APP = `okm_types_app_${tag}`;
const ROLES = `roles: { migration: { name: "${MIGRATOR}" }, app: { name: "${APP}" } }`;

type Sql = ReturnType<typeof openPostgres>;

async function onProject(
  source: string,
  body: (project: LoopProject, sql: Sql) => Promise<void>,
  config?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  try {
    if (config !== undefined) {
      await seedRows(database.url, [
        `create role ${MIGRATOR} superuser`,
        `create role ${APP}`,
        `alter schema public owner to ${MIGRATOR}`,
        `create schema app authorization ${MIGRATOR}`,
        `grant usage on schema app to ${APP}`,
      ]);
    }
    await withLoopProject(database.url, source, (project) => body(project, sql), config);
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
    if (config !== undefined) {
      const admin = openPostgres();
      try {
        await admin.unsafe(`drop role if exists ${MIGRATOR}, ${APP}`);
      } finally {
        await admin.end({ timeout: 5 });
      }
    }
  }
}

async function run(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  expect(ran.status, `okm ${argv.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

async function applied(project: LoopProject): Promise<void> {
  await run(project, "generate", "init");
  await run(project, "migrate", "apply");
  await settled(project);
}

async function settled(project: LoopProject): Promise<void> {
  expect(await run(project, "check")).toContain("ok");
  expect(await run(project, "generate", "again")).toContain("no changes");
}

function lab(name: string, type: string, extra = ""): string {
  return `const ${name} = fn("lab", { arguments: [{ name: "x", type: ${type} }], returns: t.integer(), language: "sql", body: sql\`select 1\`${extra} });`;
}

function program(body: string, options: string): string {
  return `import { schema, sql, table, t } from "okmodel/pg";
import { fn } from "okmodel/fn";
import { extension } from "okmodel/ext";
${body}
export default schema({ ${options} });
`;
}

const MOOD = 't.enum("Mood", ["ok"])';

/** The type as written, a call the application role makes, the rest of the schema, and the config. */
const GRANTED: readonly {
  readonly type: string;
  readonly call: string;
  readonly signature: string;
  readonly options?: string;
  readonly config?: string;
}[] = [
  { type: "t.integer()", call: "lab(1)", signature: "lab(integer)" },
  { type: "t.timestamp()", call: "lab(now()::timestamp)", signature: "lab(timestamp)" },
  { type: "t.varchar(20)", call: "lab('a'::varchar)", signature: "lab(varchar)" },
  { type: "t.numeric(10, 2)", call: "lab(1.5)", signature: "lab(numeric)" },
  { type: "t.varchar(20).array()", call: "lab('{a}'::varchar[])", signature: "lab(varchar[])" },
  { type: "t.numeric(10, 2).array()", call: "lab('{1.5}')", signature: "lab(numeric[])" },
  {
    type: MOOD,
    call: `lab('ok'::"Mood")`,
    signature: 'lab("Mood")',
    options: `tables: [table("d", { id: t.identity(), v: ${MOOD} })], `,
  },
  {
    type: MOOD,
    call: `app.lab('ok'::app."Mood")`,
    signature: 'app.lab(app."Mood")',
    options: `tables: [table("d", { id: t.identity(), v: ${MOOD} })], `,
    config: `${ROLES}, namespace: "app"`,
  },
  {
    type: "t.citext()",
    call: "lab(null)",
    signature: "lab(extensions.citext)",
    options: 'extensions: [extension("citext", { namespace: "extensions" })], tables: [], ',
  },
];

for (const { type, call, signature, options = "tables: [], ", config = ROLES } of GRANTED) {
  postgresTest(
    gate,
    `the grant on ${signature}, declared as ${type}, settles, and doctor reports it once it is lost`,
    async () => {
      await onProject(
        program(lab("a", type), `${options}functions: [a]`),
        async (project, sql) => {
          // The function is not there yet, which is for apply to change and not a lost grant.
          expect(await run(project, "doctor")).not.toContain("OKM1825");
          await applied(project);
          await sql.unsafe(`revoke execute on function ${signature} from public`);
          const called = await sql.begin(async (tx) => {
            await tx.unsafe(`set local role ${APP}`);
            return tx.unsafe(`select ${call} as n`);
          });
          expect(called[0]?.["n"]).toBe(1);
          expect(await run(project, "doctor")).not.toContain("OKM1825");

          await sql.unsafe(`revoke execute on function ${signature} from ${APP}`);
          const lost = await project.run("doctor");
          expect(lost.status, lost.out).not.toBe(0);
          expect(lost.out).toContain("OKM1825");
        },
        config,
      );
    },
    120_000,
  );
}

postgresTest(
  gate,
  "doctor reads the overload the grant names, and not one beside it",
  async () => {
    await onProject(
      program(
        `${lab("a", "t.varchar(20)")}\n${lab("b", "t.timestamp()")}`,
        "tables: [], functions: [a, b]",
      ),
      async (project, sql) => {
        await applied(project);
        await sql.unsafe("revoke execute on all functions in schema public from public");
        expect(await run(project, "doctor")).not.toContain("OKM1825");
        await sql.unsafe("drop function lab(timestamp)");
        expect(await run(project, "doctor")).not.toContain("OKM1825");
        await sql.unsafe(`revoke execute on function lab(varchar) from ${APP}`);
        expect((await project.run("doctor")).out).toContain("OKM1825");
      },
      ROLES,
    );
  },
  120_000,
);

/** The statements of the generated migration whose file name holds `name`. */
function statements(project: LoopProject, name: string): readonly string[] {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory).find((at) => at.includes(name) && at.endsWith(".sql"));
  return readFileSync(join(directory, file ?? `${name}.sql`), "utf8")
    .split("\n")
    .filter((line) => line.length > 0 && !line.startsWith("--"));
}

for (const [first, second, printed] of [
  ["t.text()", "t.integer()", "text"],
  ["t.varchar(20)", "t.timestamp()", "varchar(20)"],
] as const) {
  postgresTest(
    gate,
    `two overloads, ${first} and ${second}, each keep their own comment`,
    async () => {
      const source = (comment: string): string =>
        program(
          `${lab("a", first, `, comment: "${comment}"`)}\n${lab("b", second, ', comment: "two"')}`,
          "tables: [], functions: [a, b]",
        );
      await onProject(source("one"), async (project) => {
        await applied(project);
        await run(project, "migrate", "verify");
        project.write(source("three"));
        const checked = await project.run("check");
        expect(checked.status).not.toBe(0);
        expect(checked.out).toContain("1 difference");
        await run(project, "generate", "three");
        expect(statements(project, "three")).toEqual([
          `comment on function "public"."lab"(${printed}) is 'three';`,
        ]);
        await run(project, "migrate", "apply");
        await settled(project);
      });
    },
    120_000,
  );
}
