/**
 * `okm check` warns about a partition rule exactly when `okm partitions maintain` has something to
 * do. The warning used a fixed seven-day threshold, so a daily rule with `ahead: 3` warned "days
 * left, run maintain" forever while maintain printed "nothing to do".
 *
 * Each rule is applied, then `check` and `maintain` are read. A rule that has fallen behind (its
 * newest child is gone) warns, maintain creates the child, and the warning clears.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const partitionModule = JSON.stringify(join(root, "src/dialects/pg/partition.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

type Every = "day" | "week" | "month" | "year";

/** The first period of this `every`, as `YYYY-MM-DD`, in UTC. */
function start(every: Every): string {
  const now = new Date();
  const day = (offset: number): Date =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
  if (every === "day") return day(0).toISOString().slice(0, 10);
  // Weeks start on Monday.
  if (every === "week")
    return day(-((now.getUTCDay() + 6) % 7))
      .toISOString()
      .slice(0, 10);
  if (every === "month")
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
      .toISOString()
      .slice(0, 10);
  return `${String(now.getUTCFullYear())}-01-01`;
}

function schemaText(every: Every, ahead: number): string {
  return `import { schema, table, t } from ${pg};\nimport { partition } from ${partitionModule};\nexport const app = schema({ tables: [table("events", { id: t.integer(), at: t.timestamptz(), body: t.text() }, { primaryKey: ["id", "at"], partition: partition({ by: "range", key: "at", width: ${JSON.stringify(every)}, timeZone: "UTC", origin: "${start(every)}", ahead: ${String(ahead)} }) })] });\n`;
}

async function open<T>(
  every: Every,
  ahead: number,
  run: (dir: string, url: string) => Promise<T>,
): Promise<T> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-partition-warning-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
  );
  writeFileSync(join(dir, "schema.ts"), schemaText(every, ahead));
  try {
    return await run(dir, database.url);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await database.close();
  }
}

async function ok(dir: string, args: readonly string[]): Promise<string> {
  const ran = await okm(dir, args, ENV);
  expect(ran.stderr).not.toContain("error");
  expect(ran.code, ran.stdout + ran.stderr).toBe(0);
  return ran.stdout + ran.stderr;
}

/**
 * What `check` says and what `maintain` would run. `flagged` is a non-zero exit, which is drift the
 * missing children cause, or an OKM2130 line.
 */
async function reading(
  dir: string,
): Promise<{ readonly flagged: boolean; readonly maintain: string }> {
  const checked = await okm(dir, ["check"], ENV);
  return {
    flagged: checked.code !== 0 || (checked.stdout + checked.stderr).includes("OKM2130"),
    maintain: await ok(dir, ["partitions", "maintain", "events", "--dry-run"]),
  };
}

// Days a rule keeps ahead, below, at, and above the old threshold of seven.
const RULES: readonly (readonly [Every, readonly number[]])[] = [
  ["day", [1, 3, 7, 10]],
  ["week", [0, 1, 2, 4]],
  ["month", [1, 2, 3]],
  ["year", [1, 2]],
];

for (const [every, aheads] of RULES) {
  for (const ahead of aheads) {
    postgresTest(
      gate,
      `a ${every} rule with ahead ${String(ahead)} does not warn when maintain has nothing to do`,
      async () => {
        await open(every, ahead, async (dir) => {
          await ok(dir, ["generate", "init"]);
          await ok(dir, ["migrate", "apply"]);
          const read = await reading(dir);
          expect(read.maintain).toContain("nothing to do");
          expect(read.flagged).toBe(false);
        });
      },
      180_000,
    );
  }
}

postgresTest(
  gate,
  "a daily rule that fell behind is flagged, maintain creates the children, and check clears",
  async () => {
    await open("day", 1, async (dir) => {
      await ok(dir, ["generate", "init"]);
      await ok(dir, ["migrate", "apply"]);
      // The window moves with the clock. Widening `ahead` is the same state: children are due.
      writeFileSync(join(dir, "schema.ts"), schemaText("day", 3));
      const behind = await reading(dir);
      expect(behind.flagged).toBe(true);
      expect(behind.maintain).not.toContain("nothing to do");
      await ok(dir, ["partitions", "maintain", "events"]);
      const after = await reading(dir);
      expect(after.flagged).toBe(false);
      expect(after.maintain).toContain("nothing to do");
    });
  },
  180_000,
);
