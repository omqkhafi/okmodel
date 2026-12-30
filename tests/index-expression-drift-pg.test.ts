/**
 * An index with an expression reads back from Postgres in the form the builder
 * stores, so `okm check` and `okm push` settle after one push. A real change is
 * still planned, and the schema `okm pull` writes checks clean.
 *
 * decision:schema-and-ddl-one-spelling
 */

import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";

const gate = await loadPostgresGate();
const root = repoRoot();

const INDEXES: Readonly<Record<string, string>> = {
  search: 'index(toTsvector("english", c.body)).using("gin")',
  trigram: "index(sql`using gin (lower(${c.name}) gin_trgm_ops)`)",
  span: 'index(range(c.a, c.b)).using("gist")',
  hashed: 'index(sql`lower(${c.email})`).using("hash")',
  joined: "index(sql`${c.name} || ${c.email}`)",
  // A column, then an expression.
  mixed: "index(c.a, sql`lower(${c.name})`)",
  ordered: "index(sql`using btree (lower(${c.name}) text_pattern_ops desc, ${c.a})`)",
  tuned:
    "index(sql`using gin (to_tsvector('english'::regconfig, ${c.body})) with (fastupdate=off) where (${c.a} is not null)`)",
  partial:
    'index(sql`lower(${c.name})`).using("hash").with({ fillfactor: 70 }).where(sql`${c.a} > 0`)',
  // `box` has no btree operator class, so the scratch index needs the method.
  boxed: 'index(sql`box(point(${c.a}, ${c.a}), point(${c.b}, ${c.b}))`).using("gist")',
};

/** A real change of one index, and what its new definition contains. */
const CHANGES: ReadonlyArray<readonly [name: string, next: string, created: string]> = [
  ["search", 'index(toTsvector("simple", c.body)).using("gin")', "'simple'"],
  ["hashed", "index(sql`lower(${c.email})`)", "btree (lower(email))"],
  [
    "trigram",
    "index(sql`using gist (lower(${c.name}) gist_trgm_ops)`)",
    "gist (lower(name) gist_trgm_ops)",
  ],
  // The operator class alone.
  [
    "ordered",
    "index(sql`using btree (lower(${c.name}) desc, ${c.a})`)",
    "btree (lower(name) DESC, a)",
  ],
];

for (const home of ["public", "extensions"]) {
  postgresTest(
    gate,
    `an expression index settles after one push, with pg_trgm in ${home}`,
    async () => {
      const database = await createIsolatedDatabase();
      const admin = postgres(database.url, { max: 1, onnotice: () => {} });
      const cwd = project(database.url, home, INDEXES);
      const pulled = mkdtempSync(join(tmpdir(), "okm-index-pulled-"));
      try {
        if (home !== "public") await admin.unsafe(`create schema ${home}`);
        await admin.unsafe(`create extension pg_trgm schema ${home}`);
        await capture(cwd, ["push"]);
        expect((await capture(cwd, ["check"])).trimEnd().endsWith("ok")).toBe(true);
        expect(await capture(cwd, ["push"])).toContain("no changes");

        mkdirSync(join(pulled, "node_modules"));
        symlinkSync(root, join(pulled, "node_modules/okmodel"));
        config(pulled, database.url);
        await capture(pulled, ["pull", "--out", "."]);
        expect((await capture(pulled, ["check"])).trimEnd().endsWith("ok")).toBe(true);

        for (const [name, next, created] of CHANGES) {
          schemaFile(cwd, home, { ...INDEXES, [name]: next });
          await expect(capture(cwd, ["check"])).rejects.toThrow("differs");
          await capture(cwd, ["push"]);
          const rows = await admin<{ def: string }[]>`
            select pg_get_indexdef(${`public.${name}`}::regclass) as def`;
          expect(rows[0]?.def.replaceAll(`${home}.`, "")).toContain(created);
          expect(await capture(cwd, ["push"])).toContain("no changes");
          schemaFile(cwd, home, INDEXES);
          await capture(cwd, ["push"]);
        }
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        rmSync(pulled, { recursive: true, force: true });
        await admin.end();
        await database.close();
      }
    },
    240_000,
  );
}

/** Partial indexes on plain keys. The server prints a list on a `varchar` in two ways. */
const PARTIAL: Readonly<Record<string, string>> = {
  listed: "index(c.id).where(sql`st in ('a','b')`)",
  excluded: "index(c.id).where(sql`st not in ('a','b')`)",
  single: "index(c.id).unique().where(sql`st in ('a','b')`)",
  pair: "index(c.id, c.st).where(sql`st in ('a','b')`)",
};

postgresTest(
  gate,
  "a partial index with a list on a varchar column is not drift, and a changed list is",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-index-partial-"));
    try {
      config(cwd, database.url);
      partialFile(cwd, PARTIAL);
      await capture(cwd, ["generate"]);
      await capture(cwd, ["migrate", "apply"]);
      expect((await capture(cwd, ["check"])).trimEnd().endsWith("ok")).toBe(true);
      expect(await capture(cwd, ["generate"])).toContain("no changes");

      for (const name of Object.keys(PARTIAL)) {
        partialFile(cwd, { ...PARTIAL, [name]: PARTIAL[name]!.replace("'b'", "'c'") });
        const plan = await capture(cwd, ["migrate", "plan"]);
        expect(plan).toContain(`index concurrently "${name}"`);
        expect(plan).toContain("'c'");
        for (const kept of Object.keys(PARTIAL)) {
          if (kept !== name) expect(plan).not.toContain(`"${kept}"`);
        }
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

function partialFile(cwd: string, indexes: Readonly<Record<string, string>>): void {
  const declared = Object.entries(indexes).map(([name, call]) => `${call}.name("${name}")`);
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { index, schema, sql, t, table } from ${source("src/dialects/pg/index.ts")};`,
      "export const app = schema({ tables: [",
      '  table("notes", { id: t.identity(), st: t.varchar(10) },',
      `    { indexes: (c) => [${declared.join(",\n")}] }),`,
      "] });",
      "",
    ].join("\n"),
  );
}

function source(path: string): string {
  return JSON.stringify(join(root, path));
}

function schemaFile(cwd: string, home: string, indexes: Readonly<Record<string, string>>): void {
  const declared = Object.entries(indexes).map(([name, call]) => `${call}.name("${name}")`);
  writeFileSync(
    join(cwd, "schema.ts"),
    [
      `import { index, schema, sql, t, table } from ${source("src/dialects/pg/index.ts")};`,
      `import { range, toTsvector } from ${source("src/dialects/pg/expr/index.ts")};`,
      `import { extension } from ${source("src/dialects/pg/ext/index.ts")};`,
      "export const app = schema({",
      `  extensions: [extension("pg_trgm", { namespace: "${home}" })],`,
      "  tables: [",
      '    table("notes", {',
      "      id: t.identity(), body: t.text(), name: t.text(), email: t.text(),",
      "      a: t.integer(), b: t.integer(),",
      `    }, { indexes: (c) => [${declared.join(",\n")}] }),`,
      "  ],",
      "});",
      "",
    ].join("\n"),
  );
}

function config(cwd: string, url: string): void {
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${source("src/tooling/migrate/index.ts")};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
}

function project(url: string, home: string, indexes: Readonly<Record<string, string>>): string {
  const cwd = mkdtempSync(join(tmpdir(), "okm-index-drift-"));
  schemaFile(cwd, home, indexes);
  config(cwd, url);
  return cwd;
}

async function capture(cwd: string, argv: readonly string[]): Promise<string> {
  const lines: string[] = [];
  await run(argv, { cwd, stdout: (text) => lines.push(text) });
  return lines.join("");
}
