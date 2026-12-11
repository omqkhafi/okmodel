/**
 * An imported Drizzle schema baselines the database `drizzle-kit` made (decision:import-drizzle-keeps-export-and-foreign-key-names).
 *
 * The SQL is what `drizzle-kit export` printed for `tests/fixtures/drizzle-names/schema.ts`, one file
 * per Drizzle line. The test creates the database from it, then runs `okm import drizzle`,
 * `okm generate init`, and `okm migrate baseline`. Every constraint kind carries the name Drizzle
 * gave it, or baseline would plan a `rename-constraint` and refuse with OKM1858.
 */

import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { run } from "../src/tooling/migrate/commands.js";
import { importDrizzle } from "../src/tooling/migrate/import-drizzle.js";
import { DRIZZLE_FLAVORS, withDrizzleProject } from "./drizzle-flavors.js";

const gate = await loadPostgresGate();
const fixtures = join(repoRoot(), "tests/fixtures/drizzle-names");
const TABLES = readFileSync(join(fixtures, "schema.ts"), "utf8");

const POSTS_AND_USERS = ["users", "posts"];

/** `defineRelations` on the 1.0 line, `relations()` on 0.45. */
function relationsFor(defineRelations: boolean): string {
  if (defineRelations) {
    return `
import { defineRelations } from "drizzle-orm";
export const relations = defineRelations({ ${POSTS_AND_USERS.join(", ")} }, (r) => ({
  posts: { author: r.one.users({ from: r.posts.userId, to: r.users.id }) },
  users: { posts: r.many.posts() },
}));
`;
  }
  return `
import { relations } from "drizzle-orm";
export const postsRelations = relations(posts, ({ one }) => ({
  author: one(users, { fields: [posts.userId], references: [users.id] }),
}));
export const usersRelations = relations(users, ({ many }) => ({ posts: many(posts) }));
`;
}

function configText(url: string): string {
  return [
    `import { defineConfig } from "okmodel/migrate";`,
    "export default defineConfig({",
    `  schema: "./okm/schema.ts",`,
    `  tables: "./okm/tables",`,
    `  migrations: "./migrations",`,
    `  database: ${JSON.stringify(url)},`,
    "});",
    "",
  ].join("\n");
}

async function exec(url: string, statement: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    await sql.unsafe(statement);
  } finally {
    await sql.end({ timeout: 5 });
  }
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

postgresTest(
  gate,
  "import drizzle 0.45.4 with snake_case casing names the foreign key from the SQL columns",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await exec(database.url, readFileSync(join(fixtures, "casing-0.45.4.sql"), "utf8"));
      const flavor = DRIZZLE_FLAVORS[0];
      if (flavor === undefined) throw new Error("no Drizzle flavor");
      await withDrizzleProject(
        flavor,
        {
          "drizzle/schema.ts": readFileSync(join(fixtures, "schema-casing.ts"), "utf8"),
          "okmodel.config.ts": configText(database.url),
        },
        async (cwd) => {
          await importDrizzle(cwd, [
            "drizzle/schema.ts",
            "--out",
            "okm",
            "--drizzle-casing",
            "snake_case",
          ]);
          await cli(cwd, ["generate", "init"]);
          expect(await cli(cwd, ["migrate", "baseline"])).toContain("baselined");
          expect(await cli(cwd, ["migrate", "verify"])).toMatch(/^ok /);
        },
      );
    } finally {
      await database.close();
    }
  },
  120_000,
);

for (const flavor of DRIZZLE_FLAVORS) {
  for (const withRelations of [true, false]) {
    postgresTest(
      gate,
      `import drizzle ${flavor.label} ${withRelations ? "with" : "without"} relations baselines the drizzle-kit database`,
      async () => {
        const database = await createIsolatedDatabase();
        try {
          await exec(
            database.url,
            readFileSync(join(fixtures, `export-${flavor.label}.sql`), "utf8"),
          );
          const schema = withRelations ? TABLES + relationsFor(flavor.defineRelations) : TABLES;
          await withDrizzleProject(
            flavor,
            {
              "drizzle/schema.ts": schema,
              "okmodel.config.ts": configText(database.url),
            },
            async (cwd) => {
              await importDrizzle(cwd, ["drizzle/schema.ts", "--out", "okm"]);
              await cli(cwd, ["generate", "init"]);
              const text = await cli(cwd, ["migrate", "baseline"]);
              expect(text).toContain("baselined");
              expect(await cli(cwd, ["migrate", "verify"])).toMatch(/^ok /);
            },
          );
        } finally {
          await database.close();
        }
      },
      120_000,
    );
  }
}
