/**
 * `okm pull` records which functions a schema calls, so the migration of the pull runs on an empty
 * database in the order the calls need (decision:pull-records-the-functions-a-schema-calls).
 */

import { expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";

const gate = await loadPostgresGate();
const root = repoRoot();

type Case = {
  readonly title: string;
  /** SQL of the database that is pulled. `$f` is the function the case calls last. */
  readonly seed: string;
  readonly namespaces?: readonly string[];
  /** A statement and what it returns on the database the migration built. */
  readonly probe: readonly [string, Record<string, unknown>];
};

/** Names `"user"` as PostgreSQL needs it, and `f` as an author writes it. */
const NAMES = [
  { label: "an ordinary name", sql: "ff", bare: "ff" },
  { label: '"user"', sql: 'public."user"', bare: '"user"' },
] as const;

const F = `create function $f() returns int language sql immutable as $$ select 7 $$;`;

const CASES: readonly Case[] = [
  {
    title: "a column default",
    seed: `${F} create table a (id int primary key, n int default $f());`,
    probe: ["insert into a (id) values (1) returning n", { n: 7 }],
  },
  {
    title: "a generated column",
    seed: `${F} create table a (id int primary key, n int generated always as (id + $f()) stored);`,
    probe: ["insert into a (id) values (1) returning n", { n: 8 }],
  },
  {
    title: "a check",
    seed: `${F} create table a (id int primary key check (id < $f()));`,
    probe: ["insert into a (id) values (1) returning id", { id: 1 }],
  },
  {
    title: "an index expression and predicate",
    seed: `${F} create table a (id int primary key);
      create index a_sum on a ((id + $f())) where id < $f();`,
    probe: ["select count(*)::int as n from pg_indexes where indexname = 'a_sum'", { n: 1 }],
  },
  {
    title: "a SQL function that calls another",
    seed: `${F} create function aa() returns int language sql stable as $$ select $f() + 1 $$;`,
    probe: ["select aa() as n", { n: 8 }],
  },
  {
    title: "a SQL function that calls another, beside a view",
    seed: `${F} create function aa() returns int language sql stable as $$ select $f() + 1 $$;
      create table a (id int primary key);
      create view v as select id from a;`,
    probe: ["select aa() as n", { n: 8 }],
  },
  {
    title: "a chain of three functions, and a string and a comment that name a fourth",
    seed: `${F}
      create function cc() returns int language sql stable as $$ select $f() $$;
      create function bb() returns int language sql stable as $$ select cc() $$;
      create function aa() returns int language sql stable
        as $$ -- zz() is not called
          select bb() + length('zz()') $$;
      create function zz() returns int language sql stable as $$ select aa() $$;`,
    probe: ["select zz() as n", { n: 11 }],
  },
  {
    title: "a function of another selected schema",
    seed: `create schema other;
      create function other.gg() returns int language sql immutable as $$ select 5 $$;
      ${F}
      create function aa() returns int language sql stable as $$ select other.gg() + $f() $$;
      create table a (id int primary key, n int default other.gg());`,
    namespaces: ["public", "other"],
    probe: ["insert into a (id) values (1) returning n, aa() as m", { n: 5, m: 12 }],
  },
  {
    title: "an overload",
    seed: `create function $f(x int) returns int language sql immutable as $$ select x + 1 $$;
      create function $f(x text) returns int language sql immutable as $$ select length(x) $$;
      create function aa() returns int language sql stable as $$ select $f('ab'::text) $$;
      create table a (id int primary key, n int default $f(1), m int default $f('abc'::text));`,
    probe: ["insert into a (id) values (1) returning n, m, aa() as k", { n: 2, m: 3, k: 2 }],
  },
  {
    title: "a function that reads a table whose default calls another",
    seed: `${F}
      create table a (id int primary key, n int default $f());
      create function aa() returns bigint language sql stable as $$ select count(*) from a $$;
      create table b (id int primary key, n bigint default aa());`,
    probe: ["insert into b (id) values (1) returning n", { n: "0" }],
  },
  {
    title: "a table and a function that need each other",
    seed: `create table a (id int primary key);
      create function aa() returns bigint language sql stable as $$ select count(*) from a $$;
      alter table a add column n bigint default aa();`,
    probe: ["insert into a (id) values (1) returning n", { n: "0" }],
  },
  {
    title: "views, a materialized view, a policy, and a trigger condition",
    seed: `${F}
      create table a (id int primary key, n int);
      create view v as select id, $f() as k from a;
      create function aa() returns bigint language sql stable as $$ select count(*) from public.v $$;
      create view w as select aa() as total;
      create materialized view m as select aa() as total;
      create function tf() returns trigger language plpgsql as $$ begin return new; end $$;
      create trigger a_t before insert on a for each row when (new.id < $f()) execute function tf();
      alter table a enable row level security;
      create policy a_p on a using (n = $f());`,
    probe: ["select total::int as n from w", { n: 0 }],
  },
  {
    title: "a begin atomic body and a PL/pgSQL body",
    seed: `${F}
      create function cc() returns int language plpgsql stable as $$ begin return $f(); end $$;
      create function aa() returns int language sql stable begin atomic select cc() + $f(); end;
      create table a (id int primary key, n int default aa());`,
    probe: ["insert into a (id) values (1) returning n", { n: 14 }],
  },
];

for (const name of NAMES) {
  for (const item of CASES) {
    postgresTest(
      gate,
      `pull keeps the order of ${item.title}, with ${name.label}`,
      async () => {
        const database = await createIsolatedDatabase();
        const empty = await createIsolatedDatabase();
        const cwd = mkdtempSync(join(tmpdir(), "okm-pull-calls-"));
        try {
          writeConfig(cwd, database.url);
          linkOkmodel(cwd);
          await seed(database.url, item.seed.replaceAll("$f", name.sql));
          const namespaces = (item.namespaces ?? []).flatMap((one) => ["--namespace", one]);
          const report = await cli(cwd, ["pull", ...namespaces]);
          expect(report).not.toContain("as text");
          useSourceImports(cwd);
          await cli(cwd, ["generate", "init"]);
          await cli(cwd, ["migrate", "baseline"]);
          expect(await cli(cwd, ["generate", "again"])).toBe("no changes\n");
          expect(await cli(cwd, ["check"])).toMatch(/ok\n$/);
          expect(await cli(cwd, ["push"])).toContain("no changes");
          writeConfig(cwd, empty.url);
          expect(await cli(cwd, ["migrate", "apply"])).toContain("applied");
          expect(await cli(cwd, ["check"])).toMatch(/ok\n$/);
          expect(await query(empty.url, item.probe[0])).toEqual([item.probe[1]]);
        } finally {
          rmSync(cwd, { recursive: true, force: true });
          await database.close();
          await empty.close();
        }
      },
      90_000,
    );
  }
}

postgresTest(
  gate,
  "two SQL functions that call each other are pulled, and the report says the migration cannot run",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-calls-circle-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      await seed(
        database.url,
        `create function bb(x int) returns int language sql stable as $$ select x $$;
         create function aa(x int) returns int language sql stable
           as $$ select case when x > 0 then bb(x - 1) else 0 end $$;
         create or replace function bb(x int) returns int language sql stable
           as $$ select case when x > 0 then aa(x - 1) else 1 end $$;`,
      );
      const report = await cli(cwd, ["pull"]);
      expect(report).toContain("call each other");
      useSourceImports(cwd);
      await cli(cwd, ["generate", "init"]);
      await cli(cwd, ["migrate", "baseline"]);
      expect(await cli(cwd, ["generate", "again"])).toBe("no changes\n");
      expect(await cli(cwd, ["check"])).toMatch(/ok\n$/);
      expect(await cli(cwd, ["push"])).toContain("no changes");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "a stored body cannot make pull run a second statement",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-calls-body-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      // PostgreSQL stores this unchecked. Read as `begin atomic`, it would end the function early.
      await seed(
        database.url,
        `create table victim (id int primary key);
         set check_function_bodies = off;
         create function aa() returns int language sql
           as $$ select 1; end; drop table public.victim; commit; select 1 $$`,
      );
      await cli(cwd, ["pull"]);
      expect(await query(database.url, "select to_regclass('public.victim')::text as t")).toEqual([
        { t: "victim" },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

async function seed(url: string, statement: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function query(url: string, statement: string): Promise<Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return [...(await sql.unsafe(statement))];
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Points the pulled files at the source, so they load without a build. */
function useSourceImports(cwd: string): void {
  const source = (path: string): string => JSON.stringify(join(root, "src", path));
  const files = [join(cwd, "schema.ts")];
  for (const folder of ["tables", "functions", "views"]) {
    if (!existsSync(join(cwd, folder))) continue;
    for (const name of readdirSync(join(cwd, folder))) files.push(join(cwd, folder, name));
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8")
      .replaceAll('from "okmodel/pg"', `from ${source("dialects/pg/index.ts")}`)
      .replaceAll('from "okmodel/ext"', `from ${source("dialects/pg/ext/index.ts")}`)
      .replaceAll(/"okmodel\/(fn|view)"/g, (_, name: string) =>
        source(`dialects/pg/${name}/index.ts`),
      )
      .replaceAll('"okmodel/policy"', source("dialects/pg/policy.ts"));
    writeFileSync(file, text);
  }
}

function linkOkmodel(cwd: string): void {
  const directory = join(cwd, "node_modules");
  mkdirSync(directory, { recursive: true });
  symlinkSync(root, join(directory, "okmodel"));
}

function writeConfig(cwd: string, url: string): void {
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      `  schema: "./schema.ts",`,
      `  tables: "./tables",`,
      `  migrations: "./migrations",`,
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
}

async function cli(cwd: string, argv: readonly string[]): Promise<string> {
  let out = "";
  await run(argv, {
    cwd,
    stdout: (text) => {
      out += text;
    },
  });
  return out;
}
