/**
 * A table of `public` with the name of a declared table of `app`, through the CLI
 * (`decision:a-namesake-table-in-another-schema-is-left-in-place`).
 *
 * The namesake holds an index, a constraint, a trigger, a policy, a foreign key, a sequence, a
 * comment, and a grant under the names the declared table uses. Every command answers, and
 * nothing of it changes. A table the schema moves is still moved.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const NOTICE = "OKM2107 table public.c is not in the schema. okm leaves it in place.";

const ROLES = `roles: { migration: { name: "okm_namesake_migrator" }, app: { name: "okm_namesake_app" } }`;

/** `app.p` and `app.c`, with everything a table can hang on. `extra` adds a column to `c`. */
function declared(extra: boolean): string {
  return `import { fn, trigger, triggerType } from "okmodel/fn";
import { index, schema, sql, t, table } from "okmodel/pg";

const p = table("p", { id: t.integer().primaryKey() }, { namespace: "app", grants: { app: "read" } });
const c = table(
  "c",
  {
    id: t.identity(),
    n: t.integer().nullable(),
    p: t.integer().nullable(),${extra ? "\n    added: t.text().nullable()," : ""}
  },
  {
    namespace: "app",
    comment: "declared",
    grants: { app: "write" },
    indexes: (x) => [index(x.n)],
    checks: { positive: (x) => sql\`\${x.n!} > 0\` },
    foreignKeys: () => ({ c_p: { columns: ["p"], references: { table: "p", columns: ["id"] } } }),
    policies: () => ({ own: { using: sql\`n > 0\` } }),
  },
);
const touch = fn("touch", {
  namespace: "app",
  returns: triggerType,
  language: "plpgsql",
  body: sql\`begin return new; end\`,
  dependsOn: [c],
});

export default schema({
  tables: [p, c],
  functions: [touch],
  triggers: [trigger("tr_c", { on: c, timing: "before", events: ["update"], level: "row", calls: touch })],
});
`;
}

/** `public.p` and `public.c` under the same names, with what only they use. */
function namesakes(sameColumns: boolean): readonly string[] {
  const columns = sameColumns
    ? `id serial, n integer, p integer`
    : `id serial, label text not null default 'x', mood public.mood, n integer, p integer`;
  return [
    ...(sameColumns ? [] : [`create type public.mood as enum ('calm')`]),
    `create table public.p (id integer primary key)`,
    `create table public.c (${columns},
      constraint c_pkey primary key (id),
      constraint c_positive_check check (n < 100),
      constraint c_p foreign key (p) references public.p (id))`,
    `create index c_n_idx on public.c (n)`,
    `create function public.keep() returns trigger language plpgsql as 'begin return new; end'`,
    `create trigger tr_c before update on public.c for each row execute function public.keep()`,
    `alter table public.c enable row level security`,
    `create policy own on public.c using (n > 0)`,
    `comment on table public.c is 'hand made'`,
    `comment on column public.c.n is 'hand made'`,
    `grant select on public.c to okm_namesake_app`,
    `insert into public.p values (1)`,
    `insert into public.c (n, p) values (1, 1)`,
  ];
}

async function rows(url: string, text: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const found = (await sql.unsafe(text)) as unknown as Record<string, unknown>[];
    return found.map((row) => Object.values(row).join("|"));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Everything the database says about `public.p` and `public.c`, and their rows. */
async function untouched(url: string): Promise<readonly string[]> {
  const named = `c.relnamespace = 'public'::regnamespace and c.relname in ('c', 'p')`;
  const queries = [
    `select c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relacl::text,
       obj_description(c.oid, 'pg_class') from pg_class c where ${named} order by 2`,
    `select c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
       pg_get_expr(d.adbin, d.adrelid), col_description(c.oid, a.attnum)
     from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
     where ${named} order by 1, a.attnum`,
    `select c.relname, o.conname, pg_get_constraintdef(o.oid)
     from pg_constraint o join pg_class c on c.oid = o.conrelid where ${named} order by 1, 2`,
    `select indexdef from pg_indexes where schemaname = 'public' and tablename in ('c', 'p') order by 1`,
    `select pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid = t.tgrelid
     where ${named} and not t.tgisinternal order by 1`,
    `select policyname, qual from pg_policies where schemaname = 'public' and tablename = 'c'`,
    `select pg_get_serial_sequence('public.c', 'id')`,
    `select t::text from public.c t order by 1`,
    `select t::text from public.p t order by 1`,
  ];
  const found: string[] = [];
  for (const query of queries) found.push(...(await rows(url, query)));
  return found;
}

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

async function withDatabase(
  source: string,
  fn: (project: LoopProject, url: string) => Promise<void>,
  config?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    if (config !== undefined) {
      for (const role of ["okm_namesake_migrator", "okm_namesake_app"]) {
        // Another file's database shares the cluster's roles.
        await seedRows(database.url, [`create role ${role}`]).catch(() => undefined);
      }
      const name = (await rows(database.url, "select current_database()"))[0];
      await seedRows(database.url, [
        `alter schema public owner to okm_namesake_migrator`,
        `grant create on database "${name}" to okm_namesake_migrator`,
      ]);
    }
    await withLoopProject(database.url, source, (project) => fn(project, database.url), config);
  } finally {
    await database.close();
  }
}

for (const sameColumns of [true, false]) {
  const shape = sameColumns ? "the same columns" : "other columns";

  postgresTest(
    gate,
    `a namesake with ${shape} beside an applied table is left alone`,
    async () => {
      await withDatabase(
        declared(false),
        async (project, url) => {
          await ok(project, "generate", "init");
          await ok(project, "migrate", "apply");
          await seedRows(url, namesakes(sameColumns));
          const before = await untouched(url);

          expect(await ok(project, "check")).toContain(NOTICE);
          await ok(project, "migrate", "verify");
          await ok(project, "doctor");
          expect(await ok(project, "push", "--dry-run")).toContain("no changes");
          expect(await ok(project, "push")).toContain(NOTICE);
          expect(await ok(project, "generate")).toContain("no changes");
          expect(await ok(project, "pull", "--out", "pulled")).toContain("public.c");

          // A change of the declared table reaches only the declared table.
          project.write(declared(true));
          await ok(project, "generate");
          await ok(project, "migrate", "apply");
          await ok(project, "check");
          expect(await untouched(url)).toEqual(before);

          // Baseline, on the same database without its ledger.
          await seedRows(url, [
            "drop table public.okm_meta, public.okm_history, public.okm_backfill, public.okm_steps",
          ]);
          const adopted = await ok(project, "migrate", "baseline", "--json");
          expect(adopted).toContain("table public.c");
          expect(await untouched(url)).toEqual(before);
        },
        ROLES,
      );
    },
    180_000,
  );

  postgresTest(
    gate,
    `push creates the declared table beside a namesake with ${shape}`,
    async () => {
      await withDatabase(
        declared(false),
        async (project, url) => {
          await seedRows(url, namesakes(sameColumns));
          const before = await untouched(url);

          const plan = await ok(project, "push", "--dry-run");
          expect(plan).toContain('create table "app"."c"');
          expect(plan).not.toContain('"public"."c"');
          await ok(project, "push");
          expect(await ok(project, "check")).toContain(NOTICE);
          project.write(declared(true));
          await ok(project, "push");
          await ok(project, "check");

          expect(await untouched(url)).toEqual(before);
          expect(await rows(url, "select to_regclass('app.c')::text")).toEqual(["app.c"]);
        },
        ROLES,
      );
    },
    180_000,
  );
}

function moving(namespace: string): string {
  return `import { schema, t, table } from "okmodel/pg";

const c = table("c", { id: t.integer().primaryKey() }, { ${namespace} });

export default schema({ tables: [c] });
`;
}

for (const record of ["with", "without"] as const) {
  postgresTest(
    gate,
    `push still moves a table it declared, ${record} the record of declared tables`,
    async () => {
      await withDatabase(moving(""), async (project, url) => {
        await ok(project, "push");
        await seedRows(url, ["insert into public.c values (1)"]);
        // A ledger an earlier version wrote has no `tables` row.
        if (record === "without") {
          await seedRows(url, ["delete from public.okm_meta where id = 'tables'"]);
        }
        project.write(moving(`namespace: "app"`));

        expect(await ok(project, "push", "--dry-run")).toContain(
          'alter table "public"."c" set schema "app"',
        );
        await ok(project, "push");
        await ok(project, "check");

        expect(await rows(url, "select id from app.c")).toEqual(["1"]);
        expect(await rows(url, "select to_regclass('public.c')::text")).toEqual([""]);
        expect(await rows(url, "select catalog_hash from okm_meta where id = 'tables'")).toEqual([
          '[["app","c"]]',
        ]);
      });
    },
    120_000,
  );
}
