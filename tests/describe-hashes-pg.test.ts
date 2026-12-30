/**
 * `describe(schema).catalogHash` and `.startupHash` against what `okm migrate` stores.
 *
 * A project is generated and applied on real Postgres. `okm_meta.catalog_hash` is read
 * back and compared with the two hashes `describe` gives for the same schema. A changed
 * schema describes differently, and the startup check in `connect()` sees the drift.
 * Tables in two schemas of their own describe with the stored hash too.
 */

import { expect } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { OkmError } from "../src/contracts/error.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { applyProject } from "../src/tooling/migrate/apply.js";
import { generateProject } from "../src/tooling/migrate/project.js";
import { describe } from "../src/tooling/migrate/schema-api.js";

const gate = await loadPostgresGate();

/** A schema with a generated column written with a helper, so its expression is held until printed. */
const source = (extra: boolean): string => {
  const root = repoRoot();
  const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
  const expr = JSON.stringify(join(root, "src/dialects/pg/expr/index.ts"));
  return [
    `import { schema, table, t } from ${pg};`,
    `import { add } from ${expr};`,
    'const items = table("items", {',
    "  id: t.integer().primaryKey(),",
    "  a: t.integer(),",
    "  b: t.integer(),",
    "  total: t.integer().generated((c) => add(c.a, c.b)),",
    ...(extra ? ["  note: t.text().nullable(),"] : []),
    "});",
    "export const app = schema({ tables: [items] });",
    "",
  ].join("\n");
};

/** `shop.users` and `blog.posts`, which references it, beside a table of `public`. */
const placed = (): string => {
  const pg = (file: string) => JSON.stringify(join(repoRoot(), "src/dialects/pg", file));
  return `import { index, schema, sql, table, t } from ${pg("index.ts")};
import { add } from ${pg("expr/index.ts")};
import ${pg("policy.ts")};
import { sequence } from ${pg("seq/index.ts")};
const users = table("users", {
  id: t.integer().primaryKey(),
  number: sequence("user_no", { start: 10 }).column(),
  a: t.integer(),
  total: t.integer().generated((c) => add(c.a, c.id)),
  mood: t.enum("mood", ["ok", "bad"]),
}, {
  namespace: "shop",
  indexes: (c) => [index(c.a)],
  checks: { a_pos: (c) => sql\`\${c.a} > 0\` },
  policies: () => ({ own: { to: "public", using: { a: 1 } } }),
});
const posts = table("posts", {
  id: t.integer().primaryKey(),
  userId: t.integer().references("users"),
}, { namespace: "blog" });
const tags = table("tags", { id: t.integer().primaryKey(), postId: t.integer().references("posts") });
export const app = schema({ tables: [users, posts, tags] });
`;
};

function writeProject(cwd: string, url: string): void {
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    [
      `import { defineConfig } from ${JSON.stringify(join(repoRoot(), "src/tooling/migrate/index.ts"))};`,
      "export default defineConfig({",
      '  schema: "./schema.ts",',
      '  migrations: "./migrations",',
      `  database: ${JSON.stringify(url)},`,
      "});",
      "",
    ].join("\n"),
  );
  mkdirSync(join(cwd, "migrations"), { recursive: true });
}

async function stored(url: string): Promise<{ catalog_hash: string; migration_id: string }[]> {
  const sql = openPostgres(url);
  try {
    return await sql<{ catalog_hash: string; migration_id: string }[]>`
      select catalog_hash, migration_id from okm_meta where id = 'head'
    `;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Writes the schema in a project directory and imports it. A path is read once per process, so each version has its own directory. */
async function load(cwd: string, text: string) {
  writeFileSync(join(cwd, "schema.ts"), text);
  const module = (await import(join(cwd, "schema.ts"))) as {
    readonly app: Parameters<typeof describe>[0] & Parameters<typeof connect>[1]["schema"];
  };
  return module.app;
}

postgresTest(
  gate,
  "describe gives the hashes okm_meta stores, and a changed schema is a drift",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-describe-hashes-"));
    const next = mkdtempSync(join(tmpdir(), "okm-describe-hashes-next-"));
    try {
      writeProject(cwd, database.url);
      const first = await load(cwd, source(false));
      await generateProject(cwd, "init", []);
      await applyProject(cwd, { allowProtected: false, allowPooler: false });

      const meta = await stored(database.url);
      expect(meta).toHaveLength(1);
      const described = describe(first);
      expect(described.startupHash).toBe(meta[0]?.catalog_hash ?? "");
      expect(described.catalogHash).toBe(meta[0]?.catalog_hash ?? "");
      expect(described.startupHash).toMatch(/^[0-9a-f]{64}$/);

      // Describing before connecting leaves the schema's own hash right.
      const db = connect(database.url, { schema: first, max: 1 });
      await db.connected;
      await db.close();

      // A changed schema describes differently, and the startup check sees it.
      writeProject(next, database.url);
      cpSync(join(cwd, "migrations"), join(next, "migrations"), { recursive: true });
      const second = await load(next, source(true));
      const changed = describe(second);
      expect(changed.startupHash).not.toBe(described.startupHash);
      expect(changed.catalogHash).not.toBe(described.catalogHash);
      expect(changed.startupHash).not.toBe(meta[0]?.catalog_hash ?? "");
      const drifted = connect(database.url, { schema: second, max: 1 });
      const refused = await drifted.connected.then(
        () => undefined,
        (error: unknown) => error,
      );
      await drifted.close();
      expect(refused).toBeInstanceOf(OkmError);

      // Migrating to it moves okm_meta to the new hash.
      await generateProject(next, "note", []);
      await applyProject(next, { allowProtected: false, allowPooler: false });
      const after = await stored(database.url);
      expect(after[0]?.catalog_hash).toBe(changed.startupHash);
      expect(after[0]?.migration_id).not.toBe(meta[0]?.migration_id);
      const current = connect(database.url, { schema: second, max: 1 });
      await current.connected;
      await current.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(next, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "describe gives the hash okm_meta stores for tables in two schemas",
  async () => {
    const database = await createIsolatedDatabase();
    const cwd = mkdtempSync(join(tmpdir(), "okm-describe-placed-"));
    const service = mkdtempSync(join(tmpdir(), "okm-describe-placed-service-"));
    try {
      writeProject(cwd, database.url);
      const app = await load(cwd, placed());
      // Described first: it must not change what generate computes after it.
      const described = describe(app);
      await generateProject(cwd, "init", []);
      await applyProject(cwd, { allowProtected: false, allowPooler: false });

      const sql = openPostgres(database.url);
      try {
        const tables = await sql<{ at: string }[]>`
          select schemaname || '.' || tablename as at from pg_tables
          where tablename in ('users', 'posts', 'tags') order by 1
        `;
        expect(tables.map((row) => row.at)).toEqual(["blog.posts", "public.tags", "shop.users"]);
      } finally {
        await sql.end({ timeout: 5 });
      }
      const meta = await stored(database.url);
      expect(meta).toHaveLength(1);
      expect(described.startupHash).toBe(meta[0]?.catalog_hash ?? "");
      expect(describe(app).startupHash).toBe(described.startupHash);

      // A service has its own schema value, and connect() finds the same hash.
      const db = connect(database.url, { schema: await load(service, placed()), max: 1 });
      await db.connected;
      await db.close();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(service, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);
