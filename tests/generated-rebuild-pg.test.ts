/**
 * A new expression on a stored generated column, through the CLI on real Postgres.
 *
 * 15 and 16 drop the column and add it again in one statement. From 17 on the
 * server sets the expression in place. Neither is a dropped column.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { runOkm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();

/** A tsvector column with a GIN index and a comment. */
function searched(config: string, extra = ""): string {
  return `const pages = table("pages", {
  id: t.integer().primaryKey(),
  title: t.text(),
  ${extra}
  doc: t.tsvector().generated((c) => sql\`to_tsvector('${config}', \${c.title})\`).comment("the words of the title"),
}, { indexes: (c) => [index(c.doc).using("gin").name("pages_doc_idx")] });
export default schema({ tables: [pages] });`;
}

/** A column with a unique constraint, a check, an expression index, a view, and a foreign key on it. */
function constrained(suffix: string): string {
  return `const pages = table("pages", {
  id: t.integer().primaryKey(),
  title: t.text(),
  slug: t.text().generated((c) => sql\`\${c.title} || '${suffix}'\`).unique(),
}, {
  indexes: (c) => [index(sql\`lower(\${c.slug})\`).name("pages_slug_lower_idx")],
  checks: { pages_slug_filled: (c) => sql\`\${c.slug} <> ''\` },
});
const links = table("links", {
  id: t.integer().primaryKey(),
  target: t.text().nullable(),
}, { foreignKeys: () => ({ links_target_fk: { columns: ["target"], references: { table: "pages", columns: ["slug"] } } }) });
const slugs = view("slugs", { tables: [pages] }, (q) => q.pages.find({ select: ["id", "slug"] }));
export default schema({ tables: [pages, links], views: [slugs] });`;
}

type Project = {
  readonly okm: (...args: string[]) => Promise<{ status: number | null; out: string }>;
  /** Writes the schema, then runs a command that has to exit 0. */
  readonly run: (tables: string, ...args: string[]) => Promise<string>;
  readonly write: (tables: string) => void;
  readonly query: (text: string) => Promise<readonly Record<string, unknown>[]>;
  /** The newest migration file. */
  readonly latest: () => string;
  readonly major: number;
};

async function withProject(body: (project: Project) => Promise<void>): Promise<void> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-rebuild-"));
  const admin = openPostgres(database.url);
  try {
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });
`,
    );
    mkdirSync(join(dir, "migrations"));
    const [row] = await admin`select current_setting('server_version_num')::int as version`;
    const write = (tables: string): void => {
      writeFileSync(
        join(dir, "schema.ts"),
        `import { index, schema, sql, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};
import { view } from ${JSON.stringify(join(root, "src/dialects/pg/view/index.ts"))};
${tables}
`,
      );
    };
    const okm = (...args: string[]) => runOkm(dir, args);
    await body({
      okm,
      write,
      async run(tables, ...args) {
        write(tables);
        const ran = await okm(...args);
        expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
        return ran.out;
      },
      query: async (text) => [...(await admin.unsafe(text))],
      latest() {
        const file = readdirSync(join(dir, "migrations"))
          .filter((entry) => entry.endsWith(".sql"))
          .sort()
          .at(-1)!;
        return readFileSync(join(dir, "migrations", file), "utf8");
      },
      major: Math.floor(Number(row?.version) / 10_000),
    });
  } finally {
    await admin.end({ timeout: 5 });
    rmSync(dir, { recursive: true, force: true });
    await database.close();
  }
}

/** The column, the index, and the comment after the expression changed to `simple`. */
async function searchedAfter(project: Project): Promise<void> {
  const rows = await project.query("select doc::text as doc from pages order by id");
  // `simple` keeps the words `english` stems or drops.
  expect(rows.map((row) => row.doc)).toEqual(["'running':2 'the':1", "'walking':1"]);
  const [kept] = await project.query(`
    select col_description('pages'::regclass, attnum) as comment, attnotnull as required,
      to_regclass('pages_doc_idx') is not null as indexed
    from pg_attribute where attrelid = 'pages'::regclass and attname = 'doc'`);
  expect(kept).toEqual({ comment: "the words of the title", required: true, indexed: true });
}

const ROWS = "insert into pages (id, title) values (1, 'the running'), (2, 'walking')";

postgresTest(
  gate,
  "generate, apply, check, and verify change a generated expression without an ack",
  async () => {
    await withProject(async (project) => {
      await project.run(searched("english"), "generate", "init");
      await project.run(searched("english"), "migrate", "apply");
      await project.query(ROWS);
      await project.run(searched("simple"), "generate", "words");
      const text = project.latest();
      expect(text).not.toContain("okm-allow");
      expect(text).not.toContain("drop index");
      if (project.major >= 17) expect(text).toContain("set expression as");
      else {
        expect(text).toContain(`alter table "public"."pages" drop column "doc", add column "doc"`);
        expect(text).toContain("create index concurrently");
      }
      await project.run(searched("simple"), "migrate", "apply");
      await searchedAfter(project);
      expect(await project.run(searched("simple"), "check")).toContain("ok");
      await project.run(searched("simple"), "migrate", "verify");
    });
  },
  180_000,
);

postgresTest(
  gate,
  "push changes a generated expression without --allow-data-loss",
  async () => {
    await withProject(async (project) => {
      await project.run(searched("english"), "push");
      await project.query(ROWS);
      // From 17 on check and push read the server, so the column stays where it is.
      const inPlace = project.major >= 17;
      project.write(searched("simple"));
      const drifted = await project.okm("check");
      expect(drifted.out).toContain(
        inPlace ? "set expression as" : `drop column "doc", add column`,
      );
      const position = async () =>
        (
          await project.query(
            "select attnum from pg_attribute where attrelid = 'pages'::regclass and attname = 'doc'",
          )
        )[0]?.attnum;
      const before = await position();
      await project.run(searched("simple"), "push");
      expect((await position()) === before).toBe(inPlace);
      await searchedAfter(project);
      expect(await project.run(searched("simple"), "check")).toContain("ok");
    });
  },
  180_000,
);

for (const how of ["migrate", "push"] as const) {
  postgresTest(
    gate,
    `${how}: constraints, an expression index, a foreign key, and a view on the column exist after the change`,
    async () => {
      await withProject(async (project) => {
        const ship = async (tables: string, name: string): Promise<void> => {
          if (how === "push") {
            await project.run(tables, "push");
            return;
          }
          // 15 and 16 recreate the view, and a dropped view is still named.
          const recreated = name !== "init" && project.major < 17;
          if (recreated) {
            project.write(tables);
            const refused = await project.okm("generate", name);
            expect(refused.status, refused.out).not.toBe(0);
            expect(refused.out).toContain("error OKM1516");
            expect(refused.out).not.toContain("OKM1512");
          }
          const ack = recreated ? ["--ack", "OKM1516=the view is created again"] : [];
          await project.run(tables, "generate", name, ...ack);
          await project.run(tables, "migrate", "apply");
        };
        await ship(constrained("-a"), "init");
        await project.query("insert into pages (id, title) values (1, 'One'), (2, 'Two')");
        await ship(constrained("-b"), "slugs");
        await project.run(constrained("-b"), "check");
        const rows = await project.query("select slug from slugs order by id");
        expect(rows.map((row) => row.slug)).toEqual(["One-b", "Two-b"]);
        const constraints = await project.query(
          "select conname from pg_constraint where contype in ('u', 'c', 'f') and conrelid in ('pages'::regclass, 'links'::regclass) and convalidated order by 1",
        );
        expect(constraints.map((row) => row.conname)).toEqual([
          "links_target_fk",
          "pages_pages_slug_filled_check",
          "pages_slug_key",
        ]);
        const [index] = await project.query(
          "select to_regclass('pages_slug_lower_idx') is not null as built",
        );
        expect(index?.built).toBe(true);
        expect(await project.run(constrained("-b"), "check")).toContain("ok");
      });
    },
    180_000,
  );
}

/**
 * A generated column named like the field of `extract`, and objects that read a
 * rebuilt column only in SQL text.
 */
function worded(offset: number): string {
  return `const pages = table("pages", {
  id: t.integer().primaryKey(),
  at: t.timestamp(),
  year: t.integer().generated((c) => sql\`\${c.id} + ${offset}\`),
  prénom: t.integer().generated((c) => sql\`\${c.id} + ${offset}\`),
}, {
  indexes: (c) => [
    index(sql\`(extract(year from \${c.at}))\`).name("ex_idx"),
    index(sql\`abs(\${c.year})\`).name("year_abs_idx"),
    index(c.at).where(sql\`\${c.year} > 0\`).name("year_partial_idx"),
    index(c.id).where(sql\`prénom > 0\`).name("bare_partial_idx"),
  ],
  checks: {
    year_positive: (c) => sql\`\${c.year} > 0\`,
    bare_positive: () => sql\`year > 0\`,
    accent_positive: () => sql\`prénom > 0\`,
  },
});
export default schema({ tables: [pages] });`;
}

for (const how of ["migrate", "push"] as const) {
  postgresTest(
    gate,
    `${how}: what reads the column only in SQL text is dropped and created, and an extract field is not the column`,
    async () => {
      await withProject(async (project) => {
        const ship = async (tables: string, name: string): Promise<void> => {
          if (how === "push") {
            await project.run(tables, "push");
            return;
          }
          await project.run(tables, "generate", name);
          await project.run(tables, "migrate", "apply");
        };
        const built = async () =>
          (
            await project.query(`
              select c.relname::text as name from pg_index i join pg_class c on c.oid = i.indexrelid
                where i.indrelid = 'pages'::regclass and i.indisvalid and not i.indisprimary
              union all select conname from pg_constraint
                where conrelid = 'pages'::regclass and contype = 'c' and convalidated
              order by 1`)
          ).map((row) => row.name);
        const all = [
          "bare_partial_idx",
          "ex_idx",
          "pages_accent_positive_check",
          "pages_bare_positive_check",
          "pages_year_positive_check",
          "year_abs_idx",
          "year_partial_idx",
        ];
        await ship(worded(1), "init");
        expect(await built()).toEqual(all);
        await project.query("insert into pages (id, at) values (1, '2026-01-01')");
        await ship(worded(2), "moved");
        if (how === "migrate") {
          const text = project.latest();
          // `ex_idx` reads `at`, not the column named like the field.
          expect(text).not.toContain("ex_idx");
          if (project.major < 17) {
            expect(text).toContain(`drop index concurrently "public"."year_abs_idx"`);
            expect(text.indexOf(`"year_abs_idx"`)).toBeLessThan(text.indexOf(`drop column "year"`));
          }
          await project.run(worded(2), "migrate", "verify");
        }
        expect(await built()).toEqual(all);
        const [row] = await project.query(`select year, "prénom" as accent from pages`);
        expect(row).toEqual({ year: 3, accent: 3 });
        expect(await project.run(worded(2), "check")).toContain("ok");
      });
    },
    180_000,
  );
}

postgresTest(
  gate,
  "dropping a plain column still raises OKM1512 and OKM1898",
  async () => {
    await withProject(async (project) => {
      const kept = searched("english", "note: t.text().nullable(),");
      await project.run(kept, "generate", "init");
      await project.run(kept, "migrate", "apply");
      await project.query("insert into pages (id, title, note) values (1, 'one', 'two')");
      // The same plan changes the expression: that step is not the one reported.
      project.write(searched("simple"));
      const generated = await project.okm("generate", "gone");
      expect(generated.status, generated.out).not.toBe(0);
      expect(generated.out).toContain("OKM1512");
      expect(generated.out.match(/error OKM1512 step/g)).toHaveLength(1);
      const pushed = await project.okm("push");
      expect(pushed.status, pushed.out).not.toBe(0);
      expect(pushed.out).toContain("OKM1898");
      expect(pushed.out).toContain("pages.note");
      expect(pushed.out).not.toContain("pages.doc");
    });
  },
  180_000,
);
