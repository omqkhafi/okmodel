/**
 * A reserved word is a column, function, or argument name, and it is not a constraint or index name.
 *
 * Every statement quotes a column and a function, so `okm pull` writes `order`, `Order`, and
 * `"user"()`.
 * A constraint or an index whose own name is a reserved word is still listed
 * under "not pulled yet". With `.okm/pull.json` present, check and push
 * compare that name and do not run the reserved-word check.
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

postgresTest(
  gate,
  "pull writes columns named order and Order, and push keeps both and their rows",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-reserved-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      await seed(
        database.url,
        `create table keep (id int primary key, name text);
         insert into keep (id, name) values (1, 'kept');
         create table ranks (
           id int primary key,
           "order" int not null,
           "Order" text,
           note text,
           unique ("order")
         );
         insert into ranks (id, "order", "Order", note) values (1, 4, 'high', 'stay')`,
      );
      const report = await cli(cwd, ["pull"]);
      expect(report).not.toContain("reserved word");
      expect(report).not.toContain("ranks.order");
      const ranks = readFileSync(join(cwd, "tables", "ranks.ts"), "utf8");
      expect(ranks).toContain('order_2: t.integer().sqlName("order")');
      expect(ranks).toMatch(/\n\s+Order: t\.text\(\)\.nullable\(\)/);
      expect(ranks).toContain("note:");
      expect(readFileSync(join(cwd, "tables", "keep.ts"), "utf8")).toContain("name:");
      useSourceImports(cwd);
      const pushed = await cli(cwd, ["push"]);
      expect(pushed.toLowerCase()).not.toContain("drop column");
      expect(pushed.toLowerCase()).not.toContain("drop constraint");
      const checked = await cli(cwd, ["check"]);
      expect(checked).toMatch(/ok\n$/);
      const columns = await query(
        database.url,
        `select column_name from information_schema.columns
          where table_schema = 'public' and table_name = 'ranks' order by column_name`,
      );
      expect(columns.map((row) => row["column_name"])).toEqual(["Order", "id", "note", "order"]);
      const rows = await query(
        database.url,
        `select "order"::text as n, "Order" as label from ranks`,
      );
      expect(rows).toEqual([{ n: "4", label: "high" }]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "an index on a reserved column is pulled, and check and push keep it",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-reserved-idx-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      await seed(
        database.url,
        `create table shop (
           id int primary key,
           "order" int check ("order" > 0),
           note text
         );
         create index shop_order_idx on shop("order");`,
      );
      const report = await cli(cwd, ["pull"]);
      expect(report).not.toContain("shop.order");
      expect(report).not.toContain("shop.shop_order_idx");
      expect(readFileSync(join(cwd, "tables", "shop.ts"), "utf8")).toContain(
        "index(columns.order)",
      );
      useSourceImports(cwd);
      const pushed = await cli(cwd, ["push"]);
      expect(pushed).not.toContain("OKM1122");
      expect(pushed.toLowerCase()).not.toContain("drop index");
      const checked = await cli(cwd, ["check"]);
      expect(checked).toMatch(/ok\n$/);
      expect(checked).not.toContain("OKM1122");
      const indexes = await query(
        database.url,
        `select string_agg(indexname, ',' order by indexname) as names
           from pg_indexes where tablename = 'shop'`,
      );
      expect(indexes[0]?.["names"]).toBe("shop_order_idx,shop_pkey");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "a reserved index name is recorded and push does not drop it",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-reserved-name-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      await seed(
        database.url,
        `create table shop (id int primary key, note text);
         create index "Order" on shop(note);
         alter table shop add constraint "select" check (id > 0);`,
      );
      const report = await cli(cwd, ["pull"]);
      expect(report).toContain("not pulled yet");
      expect(report).toContain("shop.Order");
      expect(report).toContain("shop.select");
      const record = readFileSync(join(cwd, ".okm", "pull.json"), "utf8");
      expect(record).toContain("shop.Order");
      expect(record).toContain('"kind": "index"');
      useSourceImports(cwd);
      const pushed = await cli(cwd, ["push"]);
      expect(pushed).not.toContain("OKM1122");
      expect(pushed.toLowerCase()).not.toContain("drop index");
      const checked = await cli(cwd, ["check"]);
      expect(checked).toMatch(/ok\n$/);
      const indexes = await query(
        database.url,
        `select string_agg(indexname, ',' order by indexname) as names
           from pg_indexes where tablename = 'shop'`,
      );
      expect(indexes[0]?.["names"]).toBe("Order,shop_pkey");
      const constraints = await query(
        database.url,
        `select string_agg(conname, ',' order by conname) as names
           from pg_constraint where conrelid = 'shop'::regclass`,
      );
      expect(String(constraints[0]?.["names"])).toContain("select");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "functions and a procedure named with reserved words are pulled, and nothing after drops them",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-reserved-fn-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      await seed(
        database.url,
        `create schema other;
         create function public."user"() returns text language sql stable
           as $$ select 'u'::text $$;
         create function public."select"("from" int) returns int language sql immutable
           as $$ select "select"."from" + 1 $$;
         create procedure public."order"("limit" int) language plpgsql as $$ begin null; end $$;
         create function public."table"() returns trigger language plpgsql
           as $$ begin new.note = public."user"(); return new; end $$;
         create function other."case"() returns trigger language plpgsql
           as $$ begin return new; end $$;
         create table shop (
           id int primary key,
           note text default "user"(),
           n int check ("select"(n) > 0),
           next int generated always as ("select"(n)) stored
         );
         create index shop_select_idx on shop (("select"(n)));
         create trigger shop_insert before insert on shop
           for each row execute function public."table"();
         create trigger shop_update before update on shop
           for each row execute function other."case"();
         create view shop_view as select id, "user"() as u from shop;
         alter table shop enable row level security;
         create policy shop_own on shop using (note = "user"());
         insert into shop (id, n) values (1, 1)`,
      );
      const before = await routinesAndDependents(database.url);
      const report = await cli(cwd, ["pull", "--namespace", "public", "--namespace", "other"]);
      expect(report).not.toContain("reserved word");
      expect(report).toContain("user(): verified");
      expect(report).toContain("order(integer)");
      useSourceImports(cwd);
      await cli(cwd, ["generate", "init"]);
      await cli(cwd, ["migrate", "baseline"]);
      expect(await cli(cwd, ["generate", "again"])).toBe("no changes\n");
      expect(await cli(cwd, ["check"])).toMatch(/ok\n$/);
      expect(await cli(cwd, ["push"])).toContain("no changes");
      expect(await routinesAndDependents(database.url)).toEqual(before);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  90_000,
);

postgresTest(
  gate,
  "the migration from a pull creates reserved-word functions on an empty database",
  async () => {
    const database = await createIsolatedDatabase();
    const empty = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-pull-reserved-apply-"));
    try {
      writeConfig(cwd, database.url);
      linkOkmodel(cwd);
      // No table default calls a function: the planner creates functions after tables.
      await seed(
        database.url,
        `create function public."user"() returns text language sql stable
           as $$ select 'u'::text $$;
         create function public."table"() returns trigger language plpgsql
           as $$ begin new.note = public."user"(); return new; end $$;
         create table shop (id int primary key, note text);
         create trigger shop_insert before insert on shop
           for each row execute function public."table"();
         create view shop_view as select id, "user"() as u from shop;`,
      );
      await cli(cwd, ["pull"]);
      useSourceImports(cwd);
      await cli(cwd, ["generate", "init"]);
      writeConfig(cwd, empty.url);
      expect(await cli(cwd, ["migrate", "apply"])).toContain("applied");
      expect(await cli(cwd, ["check"])).toMatch(/ok\n$/);
      await seed(empty.url, "insert into shop (id) values (1)");
      expect(await query(empty.url, "select note, u from shop join shop_view using (id)")).toEqual([
        { note: "u", u: "u" },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
      await empty.close();
    }
  },
  90_000,
);

/** Every function, trigger, column default, index, constraint, view, and policy the seed made. */
async function routinesAndDependents(url: string): Promise<Record<string, string>[]> {
  return await query(
    url,
    `select pg_get_functiondef(p.oid) as item from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'other')
     union all select pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
     union all select pg_get_expr(adbin, adrelid) from pg_attrdef where adrelid = 'shop'::regclass
     union all select indexdef from pg_indexes where tablename = 'shop'
     union all select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'shop'::regclass
     union all select pg_get_viewdef('shop_view'::regclass)
     union all select qual from pg_policies where tablename = 'shop'
     order by 1`,
  );
}

async function seed(url: string, statement: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function query(url: string, statement: string): Promise<Record<string, string>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function useSourceImports(cwd: string): void {
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  const ext = JSON.stringify(join(root, "src/dialects/pg/ext/index.ts"));
  const files = [join(cwd, "schema.ts")];
  for (const folder of ["tables", "functions", "views"]) {
    if (!existsSync(join(cwd, folder))) continue;
    for (const name of readdirSync(join(cwd, folder))) {
      if (name.endsWith(".ts")) files.push(join(cwd, folder, name));
    }
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8")
      .replaceAll('from "okmodel/pg"', `from ${pg}`)
      .replaceAll('from "okmodel/ext"', `from ${ext}`)
      .replaceAll(/"okmodel\/(fn|view)"/g, (_, name: string) =>
        JSON.stringify(join(root, `src/dialects/pg/${name}/index.ts`)),
      )
      .replaceAll('"okmodel/policy"', JSON.stringify(join(root, "src/dialects/pg/policy.ts")));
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
