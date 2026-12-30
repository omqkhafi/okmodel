/**
 * A column that something reads changes type, or is made again, through the CLI on real Postgres.
 *
 * PostgreSQL refuses both under a policy, a generated column, a trigger, or a `begin atomic`
 * routine. The plan drops each reader first and creates it again, and a policy is away only inside
 * one transaction.
 *
 * `REQUIRE_DOCKER=1 bun test tests/type-change-readers-pg.test.ts`. `POSTGRES_VERSION=15` or `16`
 * runs the generated column cases where `set expression` does not exist.
 */

import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { applyUnits } from "../src/tooling/migrate/apply.js";
import { loadMigrations } from "../src/tooling/migrate/files.js";
import { runOkm, type Ran } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();

type Sql = ReturnType<typeof openPostgres>;

type Project = {
  readonly okm: (...args: string[]) => Promise<Ran>;
  readonly must: (...args: string[]) => Promise<string>;
  readonly write: (body: string) => void;
  /** Generates, allowing only what `acks` names, and returns the file's statements. */
  readonly generate: (...acks: string[]) => Promise<string>;
  /** `apply`, `check`, `migrate verify`, and a second `generate` that writes nothing. */
  readonly settle: () => Promise<void>;
  readonly query: (text: string) => Promise<readonly Record<string, unknown>[]>;
  readonly url: string;
  readonly admin: Sql;
  readonly major: number;
};

const from = (path: string): string => JSON.stringify(join(root, path));

async function withProject(body: (project: Project) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-readers-"));
  const admin = openPostgres(database.url);
  try {
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${from("src/tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });
`,
    );
    const [row] = await admin`select current_setting('server_version_num')::int as version`;
    const okm = (...args: string[]) => runOkm(dir, args);
    const must = async (...args: string[]): Promise<string> => {
      const ran = await okm(...args);
      expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
      return ran.out;
    };
    const migrations = () => loadMigrations(join(dir, "migrations"));
    await body({
      okm,
      must,
      url: database.url,
      admin,
      major: Math.floor(Number(row?.version) / 10_000),
      write(text) {
        writeFileSync(
          join(dir, "schema.ts"),
          `import { index, schema, sql, table, t } from ${from("src/dialects/pg/index.ts")};
import { fn, trigger, triggerType } from ${from("src/dialects/pg/fn/index.ts")};
import ${from("src/dialects/pg/policy.ts")};
import { view } from ${from("src/dialects/pg/view/index.ts")};
import { rlsTenancy } from ${from("src/runtime/tenancy/index.ts")};
${text}
`,
        );
      },
      async generate(...acks) {
        await must("generate", "change", ...acks.flatMap((code) => ["--ack", `${code}=reviewed`]));
        const latest = migrations().at(-1)!;
        // A policy is dropped and created by one unit of apply, so in one transaction.
        for (const unit of applyUnits(latest, new Set())) {
          const sqls = unit.steps.map((item) => item.step.sql);
          for (const sql of sqls) {
            const dropped = /^drop policy ("[^"]+") on (\S+)$/.exec(sql.replace(/;$/, ""));
            if (dropped === null) continue;
            const created = `create policy ${dropped[1]} on ${dropped[2]} `;
            expect(
              sqls.some((other) => other.startsWith(created)),
              `${sql} is committed without ${created}`,
            ).toBe(true);
          }
        }
        return latest.steps.map((step) => step.sql).join("\n");
      },
      async settle() {
        await must("migrate", "apply");
        await must("check");
        await must("migrate", "verify");
        expect(await must("generate", "again")).toContain("no changes");
      },
      query: async (text) => [...(await admin.unsafe(text))],
    });
  } finally {
    await admin.end({ timeout: 5 });
    rmSync(dir, { recursive: true, force: true });
    await database.close();
  }
}

/** Applies `before`, stores rows, and leaves `after` as the schema. */
async function begin(
  project: Project,
  before: string,
  after: string,
  rows = "insert into inv (id, st) values (1, 'a'), (2, 'b')",
): Promise<void> {
  project.write(before);
  await project.must("generate", "init");
  await project.must("migrate", "apply");
  await project.query(rows);
  project.write(after);
}

type Parts = {
  readonly columns?: string;
  readonly options?: readonly string[];
  readonly more?: string;
  readonly exports?: string;
};

const inv = (st: string, parts: Parts = {}): string => `
const inv = table("inv", { id: t.integer().primaryKey(), st: ${st}, ${parts.columns ?? ""} }, { ${(parts.options ?? []).join(", ")} });
${parts.more ?? ""}
export default schema({ tables: [inv]${parts.exports ?? ""} });`;

const policies = (entries: string): string => `policies: () => ({ ${entries} })`;
const TYPED = 'typed: { for: "select", to: "public", using: { st: "a" } }';
const RAW = 'raw: { for: "select", to: "public", using: sql`st = \'a\'` }';
const GENERATED = "g: t.text().generated((c) => sql`upper(${c.st})`),";
const TOTAL =
  'const total = fn("total", { returns: t.bigint(), language: "sql", volatility: "stable", body: (b) => b.sql`begin atomic select count(*) from ${inv} where st = \'a\'; end` });';

const ALL: Parts = {
  columns:
    'g: t.text().generated((c) => sql`upper(${c.st})`).comment("st in capitals").nullable(),',
  options: [
    policies(`${TYPED}, ${RAW}, shout: { for: "select", to: "public", using: sql\`g = 'A'\` }`),
    'indexes: (c) => [index(c.st).name("inv_st_idx"), index(c.g).name("inv_g_idx")]',
    "checks: { inv_g_short: (c) => sql`length(${c.g}) < 20` }",
  ],
  more: `${TOTAL}
const touch = fn("touch", { returns: triggerType, language: "plpgsql", dependsOn: [], body: sql\`begin return new; end\` });
const touched = trigger("inv_touch", { on: inv, timing: "before", events: ["update"], level: "row", calls: touch, updateOf: ["st"], when: sql\`OLD.st IS DISTINCT FROM NEW.st\` });
const shouted = view("shouted", { tables: [inv] }, (q) => q.inv.find({ select: ["id", "g"] }));
const notes = table("notes", { id: t.integer().primaryKey() }, { policies: () => ({ seen: { for: "select", to: "public", using: sql\`(select total()) > 0 and exists (select 1 from inv where inv.st = 'a')\` } }) });`,
  exports: ", functions: [total, touch], triggers: [touched], views: [shouted]",
};

/** `notes` is declared after `inv`, so the schema lists it. */
const all = (st: string): string =>
  inv(st, ALL).replace("schema({ tables: [inv]", "schema({ tables: [inv, notes]");

const CASES: Readonly<
  Record<string, { readonly parts: Parts; readonly acks?: readonly string[] }>
> = {
  "a typed policy": { parts: { options: [policies(TYPED)] } },
  "a policy in raw SQL": { parts: { options: [policies(RAW)] } },
  "a generated column": { parts: { columns: GENERATED } },
  "a begin atomic function": {
    parts: { more: TOTAL, exports: ", functions: [total]" },
    acks: ["OKM1515"],
  },
};

for (const [title, { parts, acks = [] }] of Object.entries(CASES)) {
  postgresTest(
    gate,
    `${title} reads a column that changes from varchar to text`,
    async () => {
      await withProject(async (project) => {
        await begin(project, inv("t.varchar(10)", parts), inv("t.text()", parts));
        const text = await project.generate(...acks);
        expect(text).toContain("set data type text");
        expect(text).not.toContain("alter policy");
        expect(text).not.toContain("set expression");
        expect(text).not.toContain("OKM1550");
        await project.settle();
        expect(await project.query("select id, st from inv order by id")).toEqual([
          { id: 1, st: "a" },
          { id: 2, st: "b" },
        ]);
      });
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a generated column that changes type takes what reads it with it",
  async () => {
    await withProject(async (project) => {
      const program = (g: string): string =>
        inv("t.text()", {
          columns: `g: ${g}.generated((c) => sql\`upper(\${c.st})\`),`,
          options: [
            policies('raw: { for: "select", to: "public", using: sql`g = \'A\'` }'),
            'indexes: (c) => [index(c.g).name("inv_g_idx")]',
          ],
        });
      await begin(project, program("t.varchar(10)"), program("t.text()"));
      await project.generate();
      await project.settle();
      const [kept] = await project.query("select to_regclass('inv_g_idx') is not null as indexed");
      expect(kept).toEqual({ indexed: true });
    });
  },
  60_000,
);

postgresTest(
  gate,
  "every reader of one column at once",
  async () => {
    await withProject(async (project) => {
      await begin(project, all("t.varchar(10)"), all("t.text()"));
      const text = await project.generate("OKM1515", "OKM1516");
      expect(text).not.toContain("OKM1550");
      expect(text).not.toContain("alter policy");
      await project.settle();
      expect(await project.query("select id, st, g from inv order by id")).toEqual([
        { id: 1, st: "a", g: "A" },
        { id: 2, st: "b", g: "B" },
      ]);
      const [kept] = await project.query(`
        select col_description('inv'::regclass, attnum) as comment,
          to_regclass('inv_g_idx') is not null and to_regclass('inv_st_idx') is not null as indexed,
          (select count(*)::int from pg_policies where tablename in ('inv', 'notes')) as policies,
          (select count(*)::int from pg_trigger where tgname = 'inv_touch') as triggers,
          total()::int as totals
        from pg_attribute where attrelid = 'inv'::regclass and attname = 'g'`);
      expect(kept).toEqual({
        comment: "st in capitals",
        indexed: true,
        policies: 4,
        triggers: 1,
        totals: 1,
      });
    });
  },
  120_000,
);

const SIZES: Readonly<Record<string, readonly [string, string, string, readonly string[]]>> = {
  "keeps the storage": ["t.varchar(5)", "t.varchar(10)", "'a'", []],
  "rewrites the table": ["t.integer()", "t.bigint()", "1", ["OKM1524"]],
};

for (const [title, [was, next, value, acks]] of Object.entries(SIZES)) {
  postgresTest(
    gate,
    `a type change that ${title} takes the readers with it`,
    async () => {
      await withProject(async (project) => {
        const parts: Parts = {
          columns: "g: t.text().generated((c) => sql`${c.st}::text`),",
          options: [policies(`raw: { for: "select", to: "public", using: sql\`st = ${value}\` }`)],
        };
        await begin(
          project,
          inv(was, parts),
          inv(next, parts),
          `insert into inv (id, st) values (1, ${value})`,
        );
        await project.generate(...acks);
        await project.settle();
        expect(
          await project.query("select count(*)::int as n from inv where st::text = g"),
        ).toEqual([{ n: 1 }]);
      });
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a policy that changes with the type, or leaves, is still refused without an ack",
  async () => {
    await withProject(async (project) => {
      const held = (using: string): Parts => ({
        options: [policies(`raw: { for: "select", to: "public", using: sql\`${using}\` }`)],
      });
      await begin(project, inv("t.varchar(10)", held("st = 'a'")), inv("t.text()", held("true")));
      const wider = await project.okm("generate", "wider");
      expect(wider.status).not.toBe(0);
      expect(wider.out).toContain("OKM1550");
      project.write(inv("t.text()"));
      const gone = await project.okm("generate", "gone");
      expect(gone.status).not.toBe(0);
      expect(gone.out).toContain("OKM1550");
    });
  },
  60_000,
);

/** A tenant table whose custom restrictive policy reads the column. */
const tenantNotes = (st: string): string => `
const notes = table("notes", { id: t.integer().primaryKey(), st: ${st} }, {
  policies: () => ({ open_only: { for: "select", to: "public", as: "restrictive", using: sql\`st = 'open'\` } }),
});
export default schema({ casing: "snake", tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [notes] });`;

const ONE = "11111111-1111-4111-8111-111111111111";
const TWO = "22222222-2222-4222-8222-222222222222";
const READER = "okm_type_change_reader";

/** What a login that row security applies to reads as the first tenant. */
async function visible(url: string): Promise<readonly number[]> {
  const sql = openPostgres(url);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe(`set local role ${READER}`);
      await tx.unsafe("set local statement_timeout = '500ms'");
      await tx`select set_config('app.tenant', ${ONE}, true)`;
      const rows = await tx.unsafe("select id from notes order by id");
      return rows.map((row) => Number(row.id));
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function waitsForLock(admin: Sql): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [row] = await admin`
      select count(*)::int as n from pg_locks
      where locktype = 'advisory' and not granted
        and database = (select oid from pg_database where datname = current_database())`;
    if (Number(row?.n) > 0) return;
    await Bun.sleep(50);
  }
  throw new Error("apply did not reach the create of the policy");
}

postgresTest(
  gate,
  "a tenant table is never open while its policies are away",
  async () => {
    await withProject(async (project) => {
      await begin(
        project,
        tenantNotes("t.varchar(10)"),
        tenantNotes("t.text()"),
        `insert into notes (id, tenant_id, st) values
          (1, '${ONE}', 'open'), (2, '${ONE}', 'shut'), (3, '${TWO}', 'open')`,
      );
      await project.admin.unsafe(`create role ${READER}`).catch(() => undefined);
      await project.query(`grant select on notes to ${READER}`);
      expect(await visible(project.url)).toEqual([1]);
      const policyCount = () =>
        project.query("select count(*)::int as n from pg_policies where tablename = 'notes'");
      const declared = await policyCount();
      const text = await project.generate();
      expect(text).not.toContain("disable row level security");
      expect(text).not.toContain("okm-allow");

      // Stops apply at the first policy it creates, with the drops and the type change done.
      const hold = (body: string) =>
        project.query(`create or replace function hold_policy() returns event_trigger
          language plpgsql as $$ begin ${body} end $$`);
      await hold("raise exception 'stopped half way';");
      await project.query(
        "create event trigger hold_policy on ddl_command_start when tag in ('CREATE POLICY') execute function hold_policy()",
      );
      const stopped = await project.okm("migrate", "apply");
      expect(stopped.status).not.toBe(0);
      expect(stopped.out).toContain("stopped half way");
      expect(await visible(project.url)).toEqual([1]);

      await hold("perform pg_advisory_xact_lock(4207);");
      const holder = openPostgres(project.url);
      try {
        await holder.unsafe("select pg_advisory_lock(4207)");
        const applying = project.okm("migrate", "apply");
        await waitsForLock(project.admin);
        // The table is locked until the commit, and the catalog still holds every policy.
        await expect(visible(project.url)).rejects.toThrow("statement timeout");
        expect(await policyCount()).toEqual(declared);
        await holder.unsafe("select pg_advisory_unlock(4207)");
        const ran = await applying;
        expect(ran.status, ran.out).toBe(0);
      } finally {
        await holder.end({ timeout: 5 });
      }
      await project.query("drop event trigger hold_policy");
      await project.query("drop function hold_policy()");
      expect(await visible(project.url)).toEqual([1]);
      await project.settle();
    });
  },
  120_000,
);

type Rebuild = { readonly options: readonly string[]; readonly more?: string };

const REBUILDS: Readonly<Record<string, Rebuild>> = {
  "a policy in raw SQL": {
    options: [policies('raw: { for: "select", to: "public", using: sql`g = \'A\'` }')],
  },
  "a typed policy": {
    options: [policies('typed: { for: "select", to: "public", using: { g: "A" } }')],
  },
  "a trigger that names it in when and update of": {
    options: [],
    more: `const touch = fn("touch", { returns: triggerType, language: "plpgsql", dependsOn: [], body: sql\`begin return new; end\` });
const touched = trigger("inv_touch", { on: inv, timing: "after", events: ["update"], level: "row", calls: touch, updateOf: ["g"], when: sql\`OLD.g IS DISTINCT FROM NEW.g\` });`,
  },
};

for (const [title, rebuild] of Object.entries(REBUILDS)) {
  postgresTest(
    gate,
    `a new generated expression under ${title}`,
    async () => {
      await withProject(async (project) => {
        const program = (expression: string): string =>
          inv("t.text()", {
            columns: `g: t.text().generated((c) => sql\`${expression}(\${c.st})\`),`,
            options: rebuild.options,
            ...(rebuild.more === undefined
              ? {}
              : { more: rebuild.more, exports: ", functions: [touch], triggers: [touched]" }),
          });
        await begin(project, program("upper"), program("lower"));
        const text = await project.generate();
        expect(text).not.toContain("okm-allow");
        if (project.major >= 17) expect(text).toContain("set expression as");
        else expect(text).toContain('drop column "g", add column "g"');
        await project.settle();
        expect(await project.query("select g from inv order by id")).toEqual([
          { g: "a" },
          { g: "b" },
        ]);
      });
    },
    60_000,
  );
}
