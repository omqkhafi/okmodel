/**
 * A `without overlaps` key added to a table with rows, through the CLI.
 *
 * PostgreSQL has no `using index` for such a key, so the plain `alter table`
 * adds it. It blocks writes, and overlapping rows make it fail.
 *
 * `WITHOUT OVERLAPS` needs PostgreSQL 18. Below it, apply refuses the key with OKM1812.
 */

import { expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { postgresVersionFromEnv } from "../packages/harness/src/version.js";
import { type LoopProject, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();
const hasTemporalKeys = Number(postgresVersionFromEnv()) >= 18;

type Key = "none" | "plain" | "temporal";

const KEYS: Readonly<Record<Key, string>> = {
  none: "",
  plain: `primaryKey: ["id", "during"]`,
  temporal: `primaryKey: { columns: ["id", "during"], withoutOverlaps: true }`,
};

function source(key: Key): string {
  return `import { extension } from "okmodel/ext";
import { schema, table, t } from "okmodel/pg";

const b = table("b", { id: t.integer(), during: t.tstzrange() }, { ${KEYS[key]} });

export default schema({ tables: [b], extensions: [extension("btree_gist")] });
`;
}

const APART = `insert into b (id, during) values
  (1, '[2020-01-01,2020-02-01)'), (1, '[2020-02-01,2020-03-01)')`;
const OVERLAP = `insert into b (id, during) values (1, '[2020-01-15,2020-02-15)')`;

const PRINTED = {
  none: "",
  plain: "PRIMARY KEY (id, during)",
  temporal: "PRIMARY KEY (id, during WITHOUT OVERLAPS)",
} as const;

const ACK = ["--ack", "OKM1528=no rows overlap"];

async function rows(url: string, text: string): Promise<readonly string[]> {
  const sql = openPostgres(url);
  try {
    const found = (await sql.unsafe(text)) as unknown as Record<string, unknown>[];
    return found.map((row) => Object.values(row).join("|"));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** The primary key of `b` as the server prints it, and every index of the table. */
async function stored(url: string): Promise<{ key: string; indexes: readonly string[] }> {
  const [key] = await rows(
    url,
    `select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'b'::regclass and contype = 'p'`,
  );
  const indexes = await rows(
    url,
    `select indexdef from pg_indexes where tablename = 'b' order by indexname`,
  );
  return { key: key ?? "", indexes };
}

async function ok(project: LoopProject, ...argv: string[]): Promise<string> {
  const ran = await project.run(...argv);
  if (ran.status !== 0) throw new Error(`okm ${argv.join(" ")}\n${ran.out}`);
  return ran.out;
}

function lastMigration(project: LoopProject): string {
  const directory = join(project.dir, "migrations");
  const file = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .at(-1);
  if (file === undefined) throw new Error("no migration");
  return readFileSync(join(directory, file), "utf8");
}

async function withRows(
  key: Key,
  fn: (project: LoopProject, url: string) => Promise<void>,
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    await withLoopProject(database.url, source(key), async (project) => {
      await ok(project, "generate", "init");
      await ok(project, "migrate", "apply");
      await seedRows(database.url, [APART]);
      await fn(project, database.url);
    });
  } finally {
    await database.close();
  }
}

async function change(project: LoopProject, url: string, key: Key): Promise<string> {
  project.write(source(key));
  // A plain key over the same columns cannot collide, so it asks for nothing.
  await ok(project, "generate", ...(key === "temporal" ? ACK : []));
  const migration = lastMigration(project);
  await ok(project, "migrate", "apply");
  await ok(project, "check");
  await ok(project, "migrate", "verify");
  expect((await stored(url)).key).toBe(PRINTED[key]);
  return migration;
}

if (hasTemporalKeys) {
  for (const from of ["none", "plain"] as const) {
    postgresTest(
      gate,
      `a without overlaps key added to a table with ${from === "none" ? "no" : "a plain"} key is the declared key`,
      async () => {
        await withRows(from, async (project, url) => {
          const migration = await change(project, url, "temporal");
          expect(migration).toContain("-- lock: ACCESS EXCLUSIVE\n-- weight: blocking");
          expect(migration).toContain(
            `add constraint "b_pkey" primary key ("id", "during" without overlaps)`,
          );
          expect(migration).not.toContain("using index");
          await expect(seedRows(url, [OVERLAP])).rejects.toMatchObject({ code: "23P01" });
        });
      },
      120_000,
    );
  }

  postgresTest(
    gate,
    "a without overlaps key that changes to a plain key is the declared key",
    async () => {
      await withRows("temporal", async (project, url) => {
        await change(project, url, "plain");
        await seedRows(url, [OVERLAP]);
      });
    },
    120_000,
  );

  postgresTest(
    gate,
    "overlapping rows stop a without overlaps key with nothing changed",
    async () => {
      await withRows("plain", async (project, url) => {
        await seedRows(url, [OVERLAP]);
        const before = await stored(url);
        project.write(source("temporal"));

        const refused = await project.run("generate");
        expect(refused.status).toBe(1);
        expect(refused.out).toContain("blocks writes while it builds and fails when rows overlap");
        const query = /Find the overlapping rows with "(.+)", then/.exec(refused.out)?.[1];
        expect(query).toBeDefined();
        expect(await rows(url, query ?? "")).toHaveLength(2);

        await ok(project, "generate", ...ACK);
        const applied = await project.run("migrate", "apply");
        expect(applied.status).toBe(1);
        expect(applied.out).toContain("OKM1922");
        expect(applied.out).toContain(
          "Primary key b_pkey would be violated by 2 overlapping pairs of rows. Nothing was changed.",
        );
        expect(await stored(url)).toEqual(before);
      });
    },
    120_000,
  );
} else {
  for (const from of ["none", "plain"] as const) {
    postgresTest(
      gate,
      `below 18, a without overlaps key added to a table with ${from === "none" ? "no" : "a plain"} key is OKM1812`,
      async () => {
        await withRows(from, async (project, url) => {
          const data = `select id, during from b order by during`;
          const before = { ...(await stored(url)), rows: await rows(url, data) };
          expect(before.key).toBe(PRINTED[from]);
          expect(before.rows).toHaveLength(2);
          project.write(source("temporal"));
          await ok(project, "generate", ...ACK);

          const applied = await project.run("migrate", "apply");
          expect(applied.status).toBe(5);
          expect(applied.out).toContain("OKM1812");
          expect(applied.out).toContain("Nothing was changed.");
          expect({ ...(await stored(url)), rows: await rows(url, data) }).toEqual(before);
        });
      },
      120_000,
    );
  }
}
