/**
 * A change to only the stored partition rule of a table that already exists.
 *
 * `ahead` and `keep` change the catalog and no SQL. Each case is the
 * evolution closed loop from `closed-loop.ts`, in both orders of `okm
 * partitions maintain` and the change, then a runtime `connect()`.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { closedLoop, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

/** First day of the month, `months` away from this one, as `YYYY-MM-01`. */
function monthStart(months: number): string {
  const now = new Date();
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, 1));
  return at.toISOString().slice(0, 10);
}

function source(rule: string): string {
  return `import { schema, table, t } from "okmodel/pg";
import { partition } from "okmodel/pg/partition";

const logs = table(
  "logs",
  { id: t.integer(), at: t.timestamptz(), body: t.text() },
  {
    primaryKey: ["id", "at"],
    partition: partition({ by: "range", key: "at", width: "month", timeZone: "UTC", origin: "${monthStart(-1)}", ${rule} }),
  },
);

export default schema({ tables: [logs] });
`;
}

const MAINTAIN = ["partitions", "maintain", "logs"] as const;
const AHEAD_4 = "ahead: 4";
const AHEAD_6 = "ahead: 6";
const AHEAD_2 = "ahead: 2";
const KEEP_OLD = `ahead: 4, retain: { for: "3 months", then: "detach" }`;
const KEEP_NEW = `ahead: 4, retain: { for: "6 months", then: "detach" }`;

async function runtimeConnects(url: string, schemaPath: string): Promise<void> {
  const built = (await import(schemaPath)) as { default: never };
  const db = connect(url, { schema: built.default, max: 1, requireMeta: true }) as unknown as {
    logs: { find(options: { limit: number }): Promise<readonly unknown[]> };
    close(): Promise<void>;
  };
  try {
    await db.logs.find({ limit: 1 });
  } finally {
    await db.close();
  }
}

async function loop(
  from: string,
  to: string,
  order: "maintain then change" | "change then maintain" | "change, maintain, then generate",
): Promise<void> {
  const database = await createIsolatedDatabase();
  try {
    const outcome = await closedLoop(source(from), database.url, {
      evolve: {
        next: source(to),
        seed: [`insert into logs (id, at, body) values (1, now(), 'a')`],
        ...(order === "maintain then change"
          ? { before: [MAINTAIN] }
          : order === "change then maintain"
            ? { after: [MAINTAIN] }
            : { between: [MAINTAIN] }),
      },
    });
    if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    expect(outcome.outputs["evolve generate"]).not.toContain("no changes");
    const sql = openPostgres(database.url);
    try {
      const rows = await sql.unsafe<{ count: string }[]>(`select count(*)::text from okm_history`);
      expect(Number(rows[0]?.count)).toBeGreaterThanOrEqual(2);
    } finally {
      await sql.end({ timeout: 5 });
    }
  } finally {
    await database.close();
  }
}

postgresTest(
  gate,
  "raising ahead after maintain writes a catalog-only migration and the loop closes",
  () => loop(AHEAD_4, AHEAD_6, "maintain then change"),
  300_000,
);

postgresTest(
  gate,
  "raising ahead before maintain writes a catalog-only migration and the loop closes",
  () => loop(AHEAD_4, AHEAD_6, "change then maintain"),
  300_000,
);

postgresTest(
  gate,
  "lowering ahead after maintain writes a catalog-only migration and the loop closes",
  () => loop(AHEAD_4, AHEAD_2, "maintain then change"),
  300_000,
);

postgresTest(
  gate,
  "lowering ahead before maintain writes a catalog-only migration and the loop closes",
  () => loop(AHEAD_4, AHEAD_2, "change then maintain"),
  300_000,
);

postgresTest(
  gate,
  "changing keep after maintain writes a catalog-only migration and the loop closes",
  () => loop(KEEP_OLD, KEEP_NEW, "maintain then change"),
  300_000,
);

postgresTest(
  gate,
  "changing keep before maintain writes a catalog-only migration and the loop closes",
  () => loop(KEEP_OLD, KEEP_NEW, "change then maintain"),
  300_000,
);

postgresTest(
  gate,
  "raising ahead then running maintain on the new rule before generate writes a catalog-only migration and the loop closes",
  () => loop(AHEAD_4, AHEAD_6, "change, maintain, then generate"),
  300_000,
);

postgresTest(
  gate,
  "lowering ahead then running maintain on the new rule before generate writes a catalog-only migration and the loop closes",
  () => loop(AHEAD_4, AHEAD_2, "change, maintain, then generate"),
  300_000,
);

postgresTest(
  gate,
  "changing keep then running maintain on the new rule before generate writes a catalog-only migration and the loop closes",
  () => loop(KEEP_OLD, KEEP_NEW, "change, maintain, then generate"),
  300_000,
);

postgresTest(
  gate,
  "after lowering ahead connect with requireMeta accepts the database",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source(AHEAD_4), async (project) => {
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        expect((await project.run(...MAINTAIN)).status).toBe(0);
        project.write(source(AHEAD_2));
        expect((await project.run("generate")).status).toBe(0);
        expect((await project.run("migrate", "apply")).status).toBe(0);
        await runtimeConnects(database.url, `${project.dir}/schema.ts`);
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);
