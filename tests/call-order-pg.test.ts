/**
 * A table that calls a declared function is created after it, through the CLI.
 *
 * Every program of `call-order-programs.ts` runs `generate`, `migrate apply` on an empty database,
 * `check`, `migrate verify`, and a second `generate` that has nothing to write. Then the function
 * and what uses it are taken off the table, and put back, by migrations and by `push`.
 *
 * `REQUIRE_DOCKER=1 bun test tests/call-order-pg.test.ts`
 */

import { expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { parseCatalog, serializeCatalog } from "../src/contracts/catalog/document.js";
import type { CatalogObject } from "../src/contracts/catalog/types.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { testing } from "../src/tooling/testing/index.js";
import { built, CASES, HEAD, PLAIN } from "./call-order-programs.js";
import { withLoopProject, type LoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** The functions of `public`, where the declared ones go. */
const FUNCTIONS = "select proname from pg_proc where pronamespace = 'public'::regnamespace";

async function inProject(
  source: string,
  body: (project: LoopProject, url: string) => Promise<void>,
  config?: string,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(
      database.url,
      HEAD + source,
      (project) => body(project, database.url),
      config,
    );
  } finally {
    await database.close();
  }
}

async function must(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}: ${ran.out}`);
  return ran.out;
}

function migrations(project: LoopProject): readonly string[] {
  const folder = join(project.dir, "migrations");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((file) => file.endsWith(".sql"));
}

/** Writes a schema's migration, acknowledging the drops, applies it, and compares both ways. */
async function settle(project: LoopProject, source: string, name: string): Promise<string> {
  project.write(HEAD + source);
  const before = migrations(project);
  const first = await project.run("generate", name);
  if (first.status !== 0) {
    const codes = new Set([...first.out.matchAll(/--ack (OKM\d+)=/g)].map((match) => match[1]!));
    if (codes.size === 0) throw new Error(first.out);
    const acks = [...codes].flatMap((code) => ["--ack", `${code}=the callers go with it`]);
    await must(project, "generate", name, ...acks);
  }
  const [file] = migrations(project).filter((item) => !before.includes(item));
  if (file === undefined) throw new Error("generate wrote no migration");
  await must(project, "migrate", "apply");
  await must(project, "check");
  await must(project, "migrate", "verify");
  return readFileSync(join(project.dir, "migrations", file), "utf8");
}

function inOrder(sql: string, statements: readonly string[]): void {
  const places = statements.map((statement) => sql.indexOf(statement));
  expect(places).not.toContain(-1);
  expect(places).toEqual([...places].sort((a, b) => a - b));
}

async function rows(url: string, text: string): Promise<readonly Record<string, unknown>[]> {
  const sql = openPostgres(url);
  try {
    return await sql.unsafe(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

for (const [title, { source, order }] of Object.entries(CASES)) {
  postgresTest(
    gate,
    `${title}: applies on an empty database, checks and verifies clean, and settles`,
    async () => {
      await inProject(PLAIN, async (project) => {
        inOrder(await settle(project, source, "init"), order);
        const written = migrations(project);
        await must(project, "generate", "again");
        expect(migrations(project)).toEqual(written);
      });
    },
    60_000,
  );

  postgresTest(
    gate,
    `${title}: is added to a table that exists, and removed with its function`,
    async () => {
      await inProject(PLAIN, async (project, url) => {
        await settle(project, PLAIN, "table");
        await must(project, "generate", "none");
        await settle(project, source, "link");
        expect(await rows(url, FUNCTIONS)).toHaveLength(1);
        await settle(project, PLAIN, "unlink");
        expect(await rows(url, FUNCTIONS)).toHaveLength(0);
      });
    },
    60_000,
  );

  // Push refuses to weaken row security, so it never removes a policy.
  if (title === "a policy") continue;
  postgresTest(
    gate,
    `${title}: is pushed to an empty database, taken off, and put back`,
    async () => {
      await inProject(source, async (project, url) => {
        const push = async (next: string): Promise<void> => {
          project.write(HEAD + next);
          await must(project, "push", "--allow-data-loss");
        };
        await push(source);
        await push(source);
        expect(await rows(url, FUNCTIONS)).toHaveLength(1);
        await push(PLAIN);
        expect(await rows(url, FUNCTIONS)).toHaveLength(0);
        await push(source);
        expect(await rows(url, FUNCTIONS)).toHaveLength(1);
      });
    },
    60_000,
  );
}

postgresTest(
  gate,
  "a default set after its function fills the rows that come next",
  async () => {
    const mutual = CASES["a table and a function that need each other, by a default"]!;
    await inProject(mutual.source, async (project, url) => {
      await settle(project, mutual.source, "init");
      await rows(url, "insert into d default values");
      expect((await rows(url, "select k from d")).map((row) => row.k)).toEqual(["x"]);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "nobody but the owner may run a security definer function once its table exists",
  async () => {
    const definer = CASES["a default that calls a security definer function"]!;
    await inProject(definer.source, async (project, url) => {
      await settle(project, definer.source, "init");
      const [row] = await rows(
        url,
        "select has_function_privilege('public', 'public.mk()', 'execute') as open",
      );
      expect(row?.open).toBe(false);
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a typed call follows its function into the config namespace",
  async () => {
    const typed = CASES["a generated column with a typed call"]!;
    await inProject(
      typed.source,
      async (project) => {
        const sql = await settle(project, typed.source, "init");
        inOrder(sql, ['create function "app"."up"', 'create table "app"."d"']);
      },
      'namespace: "app"',
    );
  },
  60_000,
);

for (const title of ["a check", "a table and a function that need each other, by a default"]) {
  postgresTest(
    gate,
    `testing() creates and removes ${title}`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const app = await built(CASES[title]!.source);
        const harness = await testing(open({ url: database.url, max: 1 }), { schema: app });
        expect(await rows(database.url, FUNCTIONS)).toHaveLength(1);
        await harness.close();
        expect(await rows(database.url, FUNCTIONS)).toHaveLength(0);
      } finally {
        await database.close();
      }
    },
    60_000,
  );
}

/** A function that reads the table, so its body holds one link, and columns to add. */
const counted = (columns = ""): string => `const n = table("n", { id: t.identity()${columns} });
const count = fn("count_n", { returns: t.bigint(), language: "sql", volatility: "stable", body: sql\`select count(*) from \${n}\` });
export default schema({ functions: [count], tables: [n] });`;

const PROD = `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  targets: { prod: { url: process.env.DATABASE_URL!, protected: true } },
});
`;

/** Takes the links out of a snapshot: 0.12.4 did not record them. */
function forgetLinks(project: LoopProject, id: string): void {
  const path = join(project.dir, "migrations", `${id}.catalog.json`);
  const stored = parseCatalog(readFileSync(path, "utf8"));
  const objects = stored.objects.map((object): CatalogObject => {
    const { uses: _uses, ...rest } = object;
    return rest as CatalogObject;
  });
  writeFileSync(path, serializeCatalog({ version: stored.version, objects }));
}

for (const made of ["this version", "0.12.4"]) {
  postgresTest(
    gate,
    `a protected target ${made} made takes the next expand migrations with no flag and no restamp`,
    async () => {
      await inProject(counted(), async (project, url) => {
        writeFileSync(join(project.dir, "okmodel.config.ts"), PROD);
        await must(project, "generate", "a");
        const snapshot = join(project.dir, "migrations", "0001_a.catalog.json");
        expect(readFileSync(snapshot, "utf8")).toContain('"uses"');
        if (made === "0.12.4") forgetLinks(project, "0001_a");
        await must(project, "migrate", "apply", "--target", "prod", "--allow-protected");
        const history = "select migration_id, catalog_hash from okm_history order by 1, 2";
        const first = await rows(url, history);

        // The snapshot of `b` holds the link in both cases, so `c` proves a second apply.
        for (const [name, columns] of [
          ["0002_b", ", b: t.text().nullable()"],
          ["0003_c", ", b: t.text().nullable(), c: t.text().nullable()"],
        ] as const) {
          project.write(HEAD + counted(columns));
          await must(project, "generate", name.slice(-1));
          const applied = await must(project, "migrate", "apply", "--target", "prod");
          expect(applied).toContain(`applied ${name}`);
          expect(applied).not.toContain("restamped");
        }
        expect(await rows(url, history)).toEqual(expect.arrayContaining([...first]));
        await must(project, "check", "--target", "prod");
        const again = await must(project, "migrate", "apply", "--target", "prod");
        expect(again).toContain("nothing to apply");
        expect(again).not.toContain("restamped");
      });
    },
    60_000,
  );
}
