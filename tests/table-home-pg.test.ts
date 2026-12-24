/**
 * Changes to a table that declares a `namespace`, through the CLI.
 *
 * Every statement names the table's own schema. A table of the same name in
 * `public` stands beside each one while the change is planned and applied, and
 * no statement may reach it. It goes before `check`, which reports any table of
 * `public` that the schema does not declare.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

async function rows(url: string, text: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const found = (await sql.unsafe(text)) as unknown as Record<string, unknown>[];
    return found.map((row) => Object.values(row).join("|"));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Columns, constraints, indexes, comments, and rows of the named tables of `public`. */
async function decoys(url: string, names: readonly string[]): Promise<readonly string[]> {
  const listed = names.map((name) => `'${name}'`).join(",");
  const described = await rows(
    url,
    `select c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
        pg_get_expr(d.adbin, d.adrelid), col_description(c.oid, a.attnum), c.reloptions::text
      from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
      left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
      where c.relnamespace = 'public'::regnamespace and c.relname in (${listed})
      union all
      select c.relname, o.conname, pg_get_constraintdef(o.oid), o.convalidated, null, null, null
      from pg_constraint o join pg_class c on c.oid = o.conrelid
      where c.relnamespace = 'public'::regnamespace and c.relname in (${listed})
      union all
      select tablename, indexname, indexdef, null, null, null, null from pg_indexes
      where schemaname = 'public' and tablename in (${listed})
      order by 1, 2`,
  );
  const stored: string[] = [];
  for (const name of names) {
    stored.push(...(await rows(url, `select t::text from public.${name} t order by 1`)));
  }
  return [...described, ...stored];
}

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

function lastMigration(project: LoopProject): string {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .at(-1);
  if (file === undefined) throw new Error("no migration");
  return readFileSync(join(directory, file), "utf8");
}

/**
 * Applies `before`, puts a copy of each table in `public`, seeds both, then
 * generates and applies `after`.
 */
async function changed(
  tables: Readonly<Record<string, string>>,
  before: string,
  after: string,
  seed: readonly string[],
  copied: readonly string[],
  ack: readonly string[],
  fn: (url: string, migration: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, before, async (project) => {
      await ok(project, "generate", "init");
      await ok(project, "migrate", "apply");
      const names = Object.keys(tables);
      await seedRows(database.url, [
        ...seed,
        ...names.map(
          (name) =>
            `create table public.${name} (like ${tables[name]}.${name} including defaults including constraints including indexes including comments)`,
        ),
        ...names.map((name) => `insert into public.${name} select * from ${tables[name]}.${name}`),
        ...copied,
      ]);
      const untouched = await decoys(database.url, names);
      project.write(after);
      await ok(project, "generate", ...ack);
      const migration = lastMigration(project);
      await ok(project, "migrate", "apply");
      expect(await decoys(database.url, names)).toEqual(untouched);
      await seedRows(
        database.url,
        names.map((name) => `drop table public.${name}`),
      );
      await ok(project, "check");
      await ok(project, "migrate", "verify");
      await fn(database.url, migration);
    });
  } finally {
    await database.close();
  }
}

/** `app.c` reads `crm.o`, and `crm.d` reads `app.p`. */
function linked(next: boolean): string {
  const fk = (name: string, column: string, table: string) =>
    next
      ? `foreignKeys: () => ({ ${name}: { columns: ["${column}"], references: { table: "${table}", columns: ["id"] } } }),`
      : "";
  return `import { schema, sql, table, t } from "okmodel/pg";

const o = table("o", { id: t.integer().primaryKey() }, { namespace: "crm" });
const p = table("p", { id: t.integer().primaryKey() }, { namespace: "app" });
const c = table(
  "c",
  {
    id: t.integer().primaryKey(),
    oId: t.integer(),
    during: t.tstzrange(),${next ? "\n    u: t.uuid().default(sql`gen_random_uuid()`)," : ""}
  },
  {
    namespace: "app",
    ${fk("c_o", "oId", "o")}
    ${
      next
        ? `checks: { pos: (x) => sql\`\${x.oId} > 0\` },
    exclusions: (x) => ({ noov: { on: [[x.during, "overlaps"]] } }),
    indexes: (x) => [index(x.oId)],`
        : ""
    }
  },
);
const d = table(
  "d",
  { id: t.integer().primaryKey(), pId: t.integer() },
  { namespace: "crm", ${fk("d_p", "pId", "p")} },
);

export default schema({ tables: [o, p, c, d] });
`.replace("schema, sql,", next ? "index, schema, sql," : "schema, sql,");
}

postgresTest(
  gate,
  "keys, checks, a volatile default, an exclusion, and an index reach their own schema",
  async () => {
    await changed(
      { c: "app", p: "app", o: "crm", d: "crm" },
      linked(false),
      linked(true),
      [
        `insert into crm.o values (1)`,
        `insert into app.p values (1)`,
        `insert into app.c (id, "oId", during) values (1, 1, '[2020-01-01,2020-02-01)')`,
        `insert into crm.d values (1, 1)`,
      ],
      [],
      ["--ack", "OKM1531=the rows pass", "--ack", "OKM1532=each row has its target"],
      async (url) => {
        expect(
          await rows(
            url,
            `select conrelid::regclass::text, conname, coalesce(nullif(confrelid, 0)::regclass::text, ''), convalidated
              from pg_constraint where conrelid in ('app.c'::regclass, 'crm.d'::regclass) and contype in ('f', 'c', 'x')
              order by 1, 2`,
          ),
        ).toEqual([
          "app.c|c_noov_excl||true",
          "app.c|c_o|crm.o|true",
          "app.c|c_pos_check||true",
          "crm.d|d_p|app.p|true",
        ]);
        expect(await rows(url, `select count(u) from app.c`)).toEqual(["1"]);
        expect(
          await rows(
            url,
            `select count(*) from pg_indexes where schemaname = 'app' and tablename = 'c'`,
          ),
        ).toEqual(["3"]);
      },
    );
  },
  120_000,
);

/** One table in `app` whose column, check, type, and index change in place. */
function reshaped(next: boolean): string {
  return `import { index, schema, sql, table, t } from "okmodel/pg";

const w = table(
  "w",
  {
    id: t.integer().primaryKey(),
    status: t.text().picklist(${next ? `["new"]` : `["new", "old"]`}),
    mood: t.enum("mood", ${next ? `["calm"]` : `["calm", "cross"]`}),
    n: t.integer(),
    total: t.integer()${next ? "" : ".generated((x) => sql`${x.n!} + 1`)"}${next ? "" : ".nullable()"}${next ? ".nullable()" : ""},
  },
  {
    namespace: "app",
    ${next ? `comment: "widgets",` : ""}
    indexes: (x) => [index(x.n).with({ fillfactor: ${next ? "80" : "90"} })],
  },
);

export default schema({ tables: [w] });
`;
}

postgresTest(
  gate,
  "a backfill, a check and enum swap, a dropped expression, and an index rebuild do too",
  async () => {
    await changed(
      { w: "app" },
      reshaped(false),
      reshaped(true),
      [`insert into app.w (id, status, mood, n) values (1, 'old', 'cross', 1)`],
      // The copy must not hold the enum the change drops.
      [`alter table public.w alter column mood type text`],
      [
        "--replace",
        "w.status.old=new",
        "--replace",
        "w.mood.cross=calm",
        "--ack",
        "OKM1513=the plan moves every column first",
        "--ack",
        "OKM1531=the rows pass",
      ],
      async (url) => {
        expect(await rows(url, `select status, mood::text, total from app.w`)).toEqual([
          "new|calm|2",
        ]);
        expect(
          await rows(
            url,
            `select reloptions::text from pg_class where oid = 'app.w_n_idx'::regclass`,
          ),
        ).toEqual(["{fillfactor=80}"]);
      },
    );
  },
  120_000,
);
