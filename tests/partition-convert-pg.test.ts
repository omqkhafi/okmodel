/**
 * A plain table whose schema now declares a partition.
 *
 * `okm migrate apply` with nothing pending and no `okm generate` must not run
 * the window pass on a table that is not partitioned in the database. The
 * conversion comes from `generate` and `apply`.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, seedRows, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const PLAIN = `import { schema, table, t } from "okmodel/pg";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  { primaryKey: ["id", "occurredAt"] },
);

export default schema({ tables: [events] });
`;

const PARTITIONED = `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const events = table(
  "events",
  { id: t.integer(), occurredAt: t.timestamptz(), body: t.text() },
  {
    primaryKey: ["id", "occurredAt"],
    partition: partition({ by: "range", key: "occurredAt", width: "month", timeZone: "UTC", origin: "2026-01-01", ahead: 1 }),
  },
);

export default schema({ tables: [events] });
`;

const SEED = [
  `insert into events (id, "occurredAt", body) select g, '2026-01-10T00:00:00Z'::timestamptz + (g || ' minutes')::interval, 'row ' || g from generate_series(1, 50) g`,
];

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** The reasons `generate` asks for on the rename and the check in a conversion. */
const CONVERT = ["--allow", "OKM1531=convert", "--allow", "OKM1523=convert"];

const DIGEST = `select md5(string_agg(e::text, '|' order by id)) from events e`;
const TABLES = `select count(*) from pg_class where relname like 'events%' and relkind in ('r','p')`;

postgresTest(
  gate,
  "okm migrate apply with nothing pending on a plain table whose schema declares a partition creates nothing and says to run okm generate",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PLAIN, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, SEED);
        const before = await scalar(database.url, DIGEST);
        project.write(PARTITIONED);
        const ran = await project.run("migrate", "apply");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toMatch(/OKM\d{4}/);
        expect(ran.out).toContain("okm generate");
        expect(ran.out).not.toContain("ATTACH PARTITION cannot be performed");
        expect(await scalar(database.url, TABLES)).toBe("1");
        expect(await scalar(database.url, DIGEST)).toBe(before);
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "okm partitions maintain on a plain table whose schema declares a partition creates nothing and says to run okm generate",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PLAIN, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        project.write(PARTITIONED);
        const ran = await project.run("partitions", "maintain", "events");
        expect(ran.status).not.toBe(0);
        expect(ran.out).toContain("okm generate");
        expect(await scalar(database.url, TABLES)).toBe("1");
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "generate and apply convert the plain table with rows to a partitioned table with the same rows and the loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(PLAIN, database.url, {
        evolve: { next: PARTITIONED, seed: SEED, generate: CONVERT },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(
        await scalar(database.url, `select relkind::text from pg_class where relname = 'events'`),
      ).toBe("p");
      expect(await scalar(database.url, `select count(*) from events`)).toBe("50");
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "after the refused apply, generate and apply convert the rows with an identical md5",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, PLAIN, async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await seedRows(database.url, SEED);
        const before = await scalar(database.url, DIGEST);
        project.write(PARTITIONED);
        expect((await project.run("migrate", "apply")).status).not.toBe(0);
        const generated = await project.run("generate", ...CONVERT);
        expect(generated.status).toBe(0);
        const applied = await project.run("migrate", "apply");
        expect(applied.status).toBe(0);
        expect(await scalar(database.url, DIGEST)).toBe(before);
        expect(
          await scalar(database.url, `select relkind::text from pg_class where relname = 'events'`),
        ).toBe("p");
        expect((await project.run("check")).status).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);
