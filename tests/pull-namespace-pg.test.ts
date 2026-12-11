/**
 * `okm pull` reads the configured namespace, not the session's current schema.
 *
 * The ledger and every object live in the configured namespace (`public` when the config sets
 * none), whatever search path the database carries. Pull used `current_schema()`, so a database
 * with `search_path = other, public` was pulled from `other`.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** A config that sets the namespace when one is given. */
function config(namespace: string | undefined): string {
  return `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  database: process.env.DATABASE_URL!,${namespace === undefined ? "" : `\n  namespace: ${JSON.stringify(namespace)},`}
});
`;
}

/** Seeds `public.in_public` and `other.in_other`, sets the database search path, and pulls. */
async function pulledTables(
  namespace: string | undefined,
  searchPath: string,
  seed: string,
): Promise<string[]> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    await client.unsafe(seed);
    const name = (await client.unsafe<{ d: string }[]>("select current_database() as d"))[0]?.d;
    await client.unsafe(`alter database "${name}" set search_path = ${searchPath}`);
    return await withProject(
      database.url,
      { "okmodel.config.ts": config(namespace) },
      async (project) => {
        const ran = await project.run(["pull"]);
        expect(ran.status, ran.out).toBe(0);
        return Object.keys(project.files())
          .filter((file) => file.startsWith("tables/"))
          .map((file) => file.slice("tables/".length, -".ts".length))
          .sort();
      },
    );
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

const SEED = `
  create schema other;
  create schema app_ns;
  create table public.in_public (id integer primary key);
  create table other.in_other (id integer primary key);
  create table app_ns.in_app (id integer primary key);
`;

postgresTest(
  gate,
  "pull reads public when the database search path starts with another schema",
  async () => {
    expect(await pulledTables(undefined, "other, public", SEED)).toEqual(["in_public"]);
  },
  120_000,
);

postgresTest(
  gate,
  "pull reads the configured namespace, not the search path",
  async () => {
    expect(await pulledTables("app_ns", "other, public", SEED)).toEqual(["in_app"]);
  },
  120_000,
);

postgresTest(
  gate,
  "pull with --namespace reads that schema whatever the configured namespace is",
  async () => {
    const database = await createIsolatedDatabase();
    const client = openPostgres(database.url);
    try {
      await client.unsafe(SEED);
      await withProject(
        database.url,
        { "okmodel.config.ts": config("app_ns") },
        async (project) => {
          const ran = await project.run(["pull", "--namespace", "other"]);
          expect(ran.status, ran.out).toBe(0);
          expect(Object.keys(project.files())).toContain("tables/in_other.ts");
        },
      );
    } finally {
      await client.end({ timeout: 5 });
      await database.close();
    }
  },
  120_000,
);
