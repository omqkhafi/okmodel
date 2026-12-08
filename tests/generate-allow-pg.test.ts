/**
 * `okm generate` and `okm migrate apply` agree on every code an override can silence.
 *
 * Each case seeds 499 rows, changes the schema so `generate` plans a step that
 * apply refuses, and runs generate three ways: without a terminal and without
 * `--allow` (writes nothing), with `--allow` and no terminal, and under a real
 * pseudo-terminal where it asks. The file that results applies, keeps the
 * data (md5 of the rows), and `okm check` agrees with the database.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { hasPty, okm, okmPty, stripAnsi } from "./cli-output-harness.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const tenancy = JSON.stringify(join(root, "src/runtime/tenancy/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));

const ENV = { NO_COLOR: "1" };

type Case = {
  readonly title: string;
  readonly codes: readonly string[];
  readonly before: string;
  readonly after: string;
  readonly seed: string;
  /** Flags `generate` needs besides `--allow`. */
  readonly flags?: readonly string[];
  /** Row digest before and after. The column names may differ between them. */
  readonly digestBefore: string;
  readonly digestAfter: string;
};

function header(extra = ""): string {
  return `import { schema, table, t, sql } from ${pg};\n${extra}`;
}

const CASES: readonly Case[] = [
  {
    title: "a column rename (OKM1519)",
    codes: ["OKM1519"],
    before: `${header()}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), title: t.text(), points: t.integer() })] });\n`,
    after: `${header()}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), title: t.text(), estimate: t.integer() })] });\n`,
    seed: "insert into tasks (id, title, points) select g, 'task ' || g, g % 7 from generate_series(1, 499) g",
    flags: ["--rename", "tasks.points=estimate"],
    digestBefore:
      "select md5(string_agg(row(id, title, points)::text, ',' order by id)) from tasks",
    digestAfter:
      "select md5(string_agg(row(id, title, estimate)::text, ',' order by id)) from tasks",
  },
  {
    title: "a type change on a column that has a check (OKM1524 and OKM1531)",
    codes: ["OKM1524", "OKM1531"],
    before: `${header()}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), n: t.integer() }, { checks: { n_positive: (c) => sql\`\${c.n} >= 0\` } })] });\n`,
    after: `${header()}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), n: t.bigint() }, { checks: { n_positive: (c) => sql\`\${c.n} >= 0\` } })] });\n`,
    seed: "insert into tasks (id, n) select g, g from generate_series(1, 499) g",
    digestBefore: "select md5(string_agg(row(id, n::bigint)::text, ',' order by id)) from tasks",
    digestAfter: "select md5(string_agg(row(id, n)::text, ',' order by id)) from tasks",
  },
  {
    title: "a unique constraint on a populated table (OKM1528)",
    codes: ["OKM1528"],
    before: `${header()}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), email: t.text() })] });\n`,
    after: `${header()}export const app = schema({ tables: [table("tasks", { id: t.integer().primaryKey(), email: t.text().unique() })] });\n`,
    seed: "insert into tasks (id, email) select g, 'e' || g from generate_series(1, 499) g",
    digestBefore: "select md5(string_agg(row(id, email)::text, ',' order by id)) from tasks",
    digestAfter: "select md5(string_agg(row(id, email)::text, ',' order by id)) from tasks",
  },
  {
    // A key on a column the same migration adds is all NULL and is not refused, so the key goes on a
    // column that already holds rows.
    title: "a foreign key on a populated nullable column (OKM1532)",
    codes: ["OKM1532"],
    before: `${header()}export const app = schema({ tables: [table("owners", { id: t.integer().primaryKey() }), table("tasks", { id: t.integer().primaryKey(), title: t.text(), ownerId: t.integer().nullable() })] });\n`,
    after: `${header()}export const app = schema({ tables: [table("owners", { id: t.integer().primaryKey() }), table("tasks", { id: t.integer().primaryKey(), title: t.text(), ownerId: t.integer().nullable().references("owners") })] });\n`,
    seed: "insert into owners (id) values (1); insert into tasks (id, title, \"ownerId\") select g, 't' || g, 1 from generate_series(1, 499) g",
    digestBefore: "select md5(string_agg(row(id, title)::text, ',' order by id)) from tasks",
    digestAfter: "select md5(string_agg(row(id, title)::text, ',' order by id)) from tasks",
  },
  {
    title: "removing an rlsTenancy table (OKM1550 and OKM1511)",
    codes: ["OKM1511", "OKM1550"],
    before: `import { schema, table, t } from ${pg};\nimport { rlsTenancy } from ${tenancy};\nexport const app = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [table("notes", { id: t.integer().primaryKey(), body: t.text() }), table("keep", { id: t.integer().primaryKey(), label: t.text() })] });\n`,
    after: `import { schema, table, t } from ${pg};\nimport { rlsTenancy } from ${tenancy};\nexport const app = schema({ tenancy: rlsTenancy({ key: "tenantId", type: "uuid" }), tables: [table("keep", { id: t.integer().primaryKey(), label: t.text() })] });\n`,
    seed: "insert into keep (id, label, \"tenantId\") select g, 'k' || g, gen_random_uuid() from generate_series(1, 499) g",
    digestBefore: "select md5(string_agg(row(id, label)::text, ',' order by id)) from keep",
    digestAfter: "select md5(string_agg(row(id, label)::text, ',' order by id)) from keep",
  },
];

type Scratch = { readonly dir: string; readonly url: string; readonly close: () => Promise<void> };

async function scratch(item: Case): Promise<Scratch> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-allow-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
  );
  writeFileSync(join(dir, "schema.ts"), item.before);
  expect(okm(dir, ["generate", "init"], ENV).code).toBe(0);
  expect(okm(dir, ["migrate", "apply"], ENV).code).toBe(0);
  await query(database.url, item.seed);
  writeFileSync(join(dir, "schema.ts"), item.after);
  return {
    dir,
    url: database.url,
    close: async () => {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    },
  };
}

async function query(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function migrations(dir: string): string[] {
  const folder = join(dir, "migrations");
  return existsSync(folder) ? readdirSync(folder).sort() : [];
}

function written(dir: string): string {
  const name = migrations(dir).find((file) => file.startsWith("0002_") && file.endsWith(".sql"));
  if (name === undefined) throw new Error("generate wrote no 0002 file");
  return readFileSync(join(dir, "migrations", name), "utf8");
}

function allowFlags(codes: readonly string[]): string[] {
  return codes.flatMap((code) => ["--allow", `${code}=the test acknowledges ${code}`]);
}

for (const item of CASES) {
  postgresTest(
    gate,
    `without a terminal and without --allow, generate refuses ${item.title} and writes nothing`,
    async () => {
      const env = await scratch(item);
      try {
        const before = migrations(env.dir);
        const refused = okm(env.dir, ["generate", "next", ...(item.flags ?? [])], ENV);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("OKM1510");
        expect(refused.stderr).toContain("Nothing was written.");
        for (const code of item.codes) {
          expect(refused.stderr).toContain(`--allow ${code}="<reason>"`);
        }
        expect(refused.stderr).toContain("okm generate next");
        expect(migrations(env.dir)).toEqual(before);
      } finally {
        await env.close();
      }
    },
  );

  postgresTest(
    gate,
    `--allow writes the override for ${item.title}, the file applies, and the rows keep their digest`,
    async () => {
      const env = await scratch(item);
      try {
        const digest = await query(env.url, item.digestBefore);
        const made = okm(
          env.dir,
          ["generate", "next", ...(item.flags ?? []), ...allowFlags(item.codes)],
          ENV,
        );
        expect(made.code).toBe(0);
        const text = written(env.dir);
        for (const code of item.codes) {
          expect(text).toContain(`-- okm-allow ${code}: the test acknowledges ${code}`);
        }
        expect(okm(env.dir, ["migrate", "check"], ENV).code).toBe(0);
        const applied = okm(env.dir, ["migrate", "apply"], ENV);
        expect(applied.stderr + applied.stdout).not.toContain("OKM1510");
        expect(applied.code).toBe(0);
        expect(await query(env.url, item.digestAfter)).toBe(digest);
        expect(okm(env.dir, ["check"], ENV).code).toBe(0);
      } finally {
        await env.close();
      }
    },
  );

  postgresTest(
    gate,
    `under a pseudo-terminal generate asks about ${item.title} and writes the reason`,
    async () => {
      if (!hasPty) return;
      const env = await scratch(item);
      try {
        const asked = await okmPty(env.dir, ["generate", "next", ...(item.flags ?? [])], {
          answers: ["y", "the pty answer acknowledges it"],
          env: ENV,
        });
        const plain = stripAnsi(asked.output);
        expect(asked.code).toBe(0);
        for (const code of item.codes) {
          expect(plain).toContain(`${code}: `);
          expect(written(env.dir)).toContain(
            `-- okm-allow ${code}: the pty answer acknowledges it`,
          );
        }
        expect(plain).toContain("Allow it? [y/N]");
        expect(plain).toContain("Lock: ");
        expect(okm(env.dir, ["migrate", "apply"], ENV).code).toBe(0);
      } finally {
        await env.close();
      }
    },
  );
}

postgresTest(gate, "a no under the terminal question writes nothing", async () => {
  if (!hasPty) return;
  const env = await scratch(CASES[2] as Case);
  try {
    const before = migrations(env.dir);
    const asked = await okmPty(env.dir, ["generate", "next"], { answers: ["n"], env: ENV });
    expect(asked.code).toBe(1);
    expect(migrations(env.dir)).toEqual(before);
  } finally {
    await env.close();
  }
});
