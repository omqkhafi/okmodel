/**
 * A killed CREATE INDEX CONCURRENTLY leaves an INVALID index and a started
 * step. okm check must not report ok while pg_index.indisvalid is false (N-135),
 * and the steps it and okm push print must end with okm check ok.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";
import { stepSqlHash } from "../src/tooling/migrate/step-engine.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();

postgresTest(
  gate,
  "okm check reports an INVALID index left after a killed build",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = project(database.url);
    const sql = openPostgres(database.url);
    try {
      await run(["generate", "init"], { cwd, stdout: () => undefined });
      const applied: string[] = [];
      await run(["migrate", "apply"], { cwd, stdout: (text) => applied.push(text) });
      expect(applied.join("")).toContain("applied");
      const before: string[] = [];
      await run(["check"], { cwd, stdout: (text) => before.push(text) });
      expect(before.join("")).toContain("ok");

      const indexes = await sql<{ name: string }[]>`
        select c.relname as name
        from pg_class c
        join pg_index i on i.indexrelid = c.oid
        join pg_class t on t.oid = i.indrelid
        where t.relname = 'tasks' and not i.indisprimary
      `;
      const name = indexes[0]?.name;
      expect(name).toBeDefined();
      await sql`
        update pg_index
        set indisvalid = false
        where indexrelid = (select oid from pg_class where relname = ${name ?? ""})
      `;
      await sql`
        insert into okm_steps (
          migration_id, step_index, kind, sql_hash, state, attempt, started_at
        ) values (
          '0001_init', 1, 'create-index', 'killed', 'started', 1, now()
        )
      `;
      let message = "";
      try {
        await run(["check"], { cwd, stdout: () => undefined });
      } catch (error) {
        message = error instanceof OkmError ? `${error.code}: ${error.message}` : String(error);
      }
      expect(message).toContain("INVALID");
      expect(message).toContain(name ?? "");
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

type Repair = {
  readonly url: string;
  readonly cwd: string;
  readonly table: string;
  /** Points the project at a schema whose table `n` has this column and these options. */
  readonly declare: (title: string, options?: string) => void;
  readonly query: (text: string) => Promise<readonly unknown[]>;
  readonly ran: (...args: readonly string[]) => Promise<string>;
};

/** A project on its own database, with the table `n` in `namespace` and its schema file. */
async function repairing(
  namespace: string | undefined,
  body: (at: Repair) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = project(database.url);
  const sql = openPostgres(database.url);
  const ran = async (...args: readonly string[]): Promise<string> => {
    const { code, stdout, stderr } = await okm(cwd, args, { NO_COLOR: "1" });
    return `${String(code)}\n${stdout}${stderr}`;
  };
  const place = namespace === undefined ? "" : `namespace: ${JSON.stringify(namespace)}, `;
  try {
    await body({
      url: database.url,
      cwd,
      table: namespace === undefined ? "public.n" : `"${namespace}".n`,
      declare: (title, options = "") => {
        writeFileSync(
          join(cwd, "schema.ts"),
          `import { index, schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};
export default schema({ tables: [table("n", { id: t.integer().primaryKey(), s: ${title} }, { ${place}${options} })] });
void index;
`,
        );
      },
      query: (text) => sql.unsafe(text),
      ran,
    });
  } finally {
    await sql.end({ timeout: 5 });
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

const UNIQUE = "indexes: (c) => [index(c.s).unique()]";

/** Two rows with one value, then a unique build that fails on them and leaves its index INVALID. */
async function leaveInvalid(at: Repair, create: string): Promise<void> {
  await at.query(`insert into ${at.table} (id, s) values (1, 'a'), (2, 'a')`);
  await expect(at.query(create)).rejects.toThrow("could not create unique index");
}

/** The lines of a report that are statements starting with `lead`. */
function printed(output: string, lead: string): readonly string[] {
  return output.split("\n").filter((line) => line.startsWith(lead));
}

/** Removes the duplicate, as the text says, then runs every `drop index` line as it is. */
async function dropAsPrinted(at: Repair, output: string): Promise<void> {
  expect(output).toContain("Duplicate rows are the usual cause");
  await at.query(`delete from ${at.table} where id = 2`);
  const drops = printed(output, "drop index");
  expect(drops).toHaveLength(1);
  for (const drop of drops) await at.query(drop);
}

async function expectOk(at: Repair): Promise<void> {
  expect(await at.ran("check")).toMatch(/^0\n(allow .*\n)*ok$/m);
}

postgresTest(
  gate,
  "a migration that died on duplicate rows: the drop and okm migrate apply end with check ok",
  async () => {
    await repairing(undefined, async (at) => {
      at.declare("t.text()");
      expect(await at.ran("generate", "init")).toStartWith("0");
      expect(await at.ran("migrate", "apply")).toStartWith("0");
      at.declare("t.text()", UNIQUE);
      expect(await at.ran("generate", "s", "--ack", "OKM1529=checked by hand")).toStartWith("0");
      const file = readFileSync(join(at.cwd, "migrations", "0002_s.sql"), "utf8");
      const create = /^create unique index concurrently .*$/m.exec(file)?.[0]?.replace(/;$/, "");
      if (create === undefined) throw new Error("the migration builds no unique index");
      await leaveInvalid(at, create);
      // The process died before it could drop the index: the marker is still `started`.
      await at.query(
        `insert into okm_steps (migration_id, step_index, kind, sql_hash, state, attempt, started_at)
         values ('0002_s', 0, 'create-index', '${stepSqlHash(create)}', 'started', 1, now())`,
      );

      const check = await at.ran("check");
      expect(check).toContain('drop index concurrently "public"."n_s_idx"');
      expect(check).toContain("Then run okm migrate apply, which finishes the step.");
      await dropAsPrinted(at, check);
      const applied = await at.ran("migrate", "apply");
      expect(applied).toStartWith("0");
      expect(applied).toContain("applied 0002_s");
      await expectOk(at);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "an index push left INVALID: the drop and okm push again end with check ok",
  async () => {
    await repairing(undefined, async (at) => {
      at.declare("t.text()");
      expect(await at.ran("push")).toStartWith("0");
      at.declare("t.text()", UNIQUE);
      await leaveInvalid(at, "create unique index concurrently n_s_idx on public.n (s)");
      const push = await at.ran("push");
      expect(push).toStartWith("1");
      expect(push).toContain("Then run okm push again");
      await dropAsPrinted(at, push);
      expect(await at.ran("push")).toStartWith("0");
      await expectOk(at);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "check with no step in flight: the statements it printed end with check ok",
  async () => {
    // A name that needs quotes, in a schema that does.
    await repairing("Oth er", async (at) => {
      at.declare("t.text()");
      expect(await at.ran("push")).toStartWith("0");
      at.declare("t.text()", `indexes: (c) => [index(c.s).unique().name('We "ird')]`);
      await leaveInvalid(at, `create unique index concurrently "We ""ird" on "Oth er".n (s)`);
      const check = await at.ran("check");
      expect(printed(check, "drop index")).toEqual(['drop index concurrently "Oth er"."We ""ird"']);
      expect(check).toContain(`Then run the create index statement above for "We ""ird".`);
      await dropAsPrinted(at, check);
      for (const create of printed(check, "create unique index")) await at.query(create);
      await expectOk(at);
    });
    // A unique column is a constraint: one more statement attaches the index.
    await repairing(undefined, async (at) => {
      at.declare("t.text()");
      expect(await at.ran("push")).toStartWith("0");
      at.declare("t.text().unique()");
      await leaveInvalid(at, "create unique index concurrently n_s_key on public.n (s)");
      const check = await at.ran("check");
      expect(check).toContain('up to the last one that names "n_s_key".');
      await dropAsPrinted(at, check);
      for (const create of printed(check, "create unique index")) await at.query(create);
      for (const attach of printed(check, "alter table")) await at.query(attach);
      await expectOk(at);
    });
  },
  120_000,
);

postgresTest(
  gate,
  "the printed drop of a partitioned table's INVALID index runs",
  async () => {
    await repairing(undefined, async (at) => {
      at.declare("t.text()");
      expect(await at.ran("push")).toStartWith("0");
      await at.query("create table public.p (id int, s text) partition by range (id)");
      await at.query("create table public.p1 partition of public.p for values from (0) to (9)");
      await at.query("create index p_s_idx on only public.p (s)");
      const [drop = ""] = printed(await at.ran("check"), "drop index");
      expect(drop).toBe('drop index "public"."p_s_idx"');
      await at.query(drop);
      expect(await at.ran("check")).not.toContain("INVALID");
    });
  },
  120_000,
);

function project(url: string): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-invalid-idx-"));
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { index, schema, table, t } from ${pg};`,
      "export default schema({",
      "  tables: [",
      '    table("tasks", {',
      "      id: t.integer().primaryKey(),",
      "      title: t.text(),",
      "    }, {",
      "      indexes: (columns) => [index(columns.title)],",
      "    }),",
      "  ],",
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${migrate};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
  return cwd;
}
