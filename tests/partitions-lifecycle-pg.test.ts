/**
 * The partition lifecycle through the CLI on real Postgres.
 *
 * Raising `ahead` generates a migration apply accepts. `okm partitions
 * maintain` and `okm generate` agree in both orders. A child that `keep`
 * detached is retained by design: `check`, `push`, and `generate` leave it
 * alone, a second `maintain` does nothing, and a table with the same name
 * that OKM never recorded is still drift. Dates are relative to today, in UTC.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const partitionModule = JSON.stringify(join(root, "src/dialects/pg/partition.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

/** First day of the month, `months` away from this one, as `YYYY-MM-01`. */
function monthStart(months: number): string {
  const now = new Date();
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, 1));
  return at.toISOString().slice(0, 10);
}

function schemaText(table: string, rule: string): string {
  return `import { schema, table, t } from ${pg};\nimport { partition } from ${partitionModule};\nexport const app = schema({ tables: [table(${JSON.stringify(table)}, { id: t.integer(), at: t.timestamptz(), body: t.text() }, { primaryKey: ["id", "at"], partition: partition({ by: "range", key: "at", width: "month", timeZone: "UTC", ${rule} }) })] });\n`;
}

async function open<T>(run: (dir: string, url: string) => Promise<T>): Promise<T> {
  const database = await createIsolatedDatabase();
  const dir = mkdtempSync(join(tmpdir(), "okm-partitions-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(database.url)} });\n`,
  );
  writeFileSync(
    join(dir, "schema.ts"),
    schemaText("audit_logs", `origin: "${monthStart(0)}", ahead: 1`),
  );
  try {
    return await run(dir, database.url);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await database.close();
  }
}

async function scalar(url: string, text: string): Promise<string> {
  const sql = openPostgres(url);
  try {
    const rows = (await sql.unsafe(text)) as unknown as Record<string, string | null>[];
    return Object.values(rows[0] ?? {})[0] ?? "";
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function children(url: string, parent: string): Promise<string> {
  return scalar(
    url,
    `select count(*) from pg_inherits where inhparent = '${parent}'::regclass and not inhdetachpending`,
  );
}

async function ok(dir: string, args: readonly string[]): Promise<string> {
  const ran = await okm(dir, args, ENV);
  expect(ran.stderr).not.toContain("error");
  expect(ran.code).toBe(0);
  return ran.stdout;
}

postgresTest(
  gate,
  "raising ahead on a partitioned table generates a migration apply accepts",
  async () => {
    await open(async (dir, url) => {
      writeFileSync(
        join(dir, "schema.ts"),
        schemaText("audit_logs", `origin: "${monthStart(0)}", ahead: 4`),
      );
      await ok(dir, ["generate", "init"]);
      await ok(dir, ["migrate", "apply"]);
      expect(await children(url, "audit_logs")).toBe("5");
      writeFileSync(
        join(dir, "schema.ts"),
        schemaText("audit_logs", `origin: "${monthStart(0)}", ahead: 6`),
      );
      await ok(dir, ["generate", "p"]);
      await ok(dir, ["migrate", "apply"]);
      expect(await children(url, "audit_logs")).toBe("7");
      await ok(dir, ["check"]);
    });
  },
  180_000,
);

postgresTest(
  gate,
  "maintain then generate writes a migration with no SQL for the children maintain created, and check is ok",
  async () => {
    await open(async (dir, url) => {
      await ok(dir, ["generate", "init"]);
      await ok(dir, ["migrate", "apply"]);
      writeFileSync(
        join(dir, "schema.ts"),
        schemaText("audit_logs", `origin: "${monthStart(0)}", ahead: 3`),
      );
      const created = await ok(dir, ["partitions", "maintain", "audit_logs"]);
      expect(created).toContain("attach partition");
      expect(await children(url, "audit_logs")).toBe("4");
      // The children exist, so the migration has no SQL. It carries the new rule.
      expect(await ok(dir, ["generate", "n"])).toContain("_n.sql");
      expect(readFileSync(join(dir, "migrations", "0002_n.sql"), "utf8")).toContain("-- no steps");
      await ok(dir, ["migrate", "apply"]);
      await ok(dir, ["check"]);
      writeFileSync(
        join(dir, "schema.ts"),
        schemaText("audit_logs", `origin: "${monthStart(0)}", ahead: 5`),
      );
      await ok(dir, ["partitions", "maintain", "audit_logs"]);
      await ok(dir, ["generate", "later"]);
      await ok(dir, ["migrate", "apply"]);
      expect(await children(url, "audit_logs")).toBe("6");
      expect(await ok(dir, ["generate", "again"])).toBe("no changes\n");
      await ok(dir, ["check"]);
    });
  },
  240_000,
);

postgresTest(
  gate,
  "generate, apply, maintain, then generate says no changes, and check is ok",
  async () => {
    await open(async (dir, url) => {
      await ok(dir, ["generate", "init"]);
      await ok(dir, ["migrate", "apply"]);
      writeFileSync(
        join(dir, "schema.ts"),
        schemaText("audit_logs", `origin: "${monthStart(0)}", ahead: 3`),
      );
      await ok(dir, ["generate", "n"]);
      await ok(dir, ["migrate", "apply"]);
      expect(await ok(dir, ["partitions", "maintain", "audit_logs"])).toBe("nothing to do\n");
      expect(await ok(dir, ["generate", "again"])).toBe("no changes\n");
      expect(await children(url, "audit_logs")).toBe("4");
      await ok(dir, ["check"]);
    });
  },
  180_000,
);

const KEEP = `origin: "${monthStart(-6)}", ahead: 1, retain: { for: "3 months", then: "detach" }`;

postgresTest(
  gate,
  "a child that keep detached is retained: check, push, generate, and a second maintain leave it alone",
  async () => {
    await open(async (dir, url) => {
      writeFileSync(join(dir, "schema.ts"), schemaText("logs", KEEP));
      await ok(dir, ["generate", "init"]);
      await ok(dir, ["migrate", "apply"]);
      const old = monthStart(-6).slice(0, 7).replace("-", "_");
      await scalar(
        url,
        `insert into logs (id, at, body) values (1, '${monthStart(-6)}T12:00:00Z', 'old'), (2, '${monthStart(-6)}T13:00:00Z', 'older') returning 1`,
      );
      const attached = Number(await children(url, "logs"));
      const detached = await ok(dir, ["partitions", "maintain", "logs"]);
      expect(detached).toContain("detach partition");
      expect(detached).toContain("insert into");
      const standalone = Number(
        await scalar(
          url,
          "select count(*) from pg_class where relname like 'logs\\_20%' and relkind = 'r' and not relispartition",
        ),
      );
      expect(standalone).toBeGreaterThan(0);
      expect(Number(await children(url, "logs"))).toBe(attached - standalone);
      expect(await scalar(url, `select count(*) from logs_${old}`)).toBe("2");

      await ok(dir, ["check"]);
      expect(await ok(dir, ["partitions", "maintain", "logs"])).toBe("nothing to do\n");
      const pushed = await okm(dir, ["push"], ENV);
      expect(pushed.code).toBe(0);
      expect(
        Number(
          await scalar(
            url,
            "select count(*) from pg_class where relname like 'logs\\_20%' and relkind = 'r' and not relispartition",
          ),
        ),
      ).toBe(standalone);
      expect(await scalar(url, `select count(*) from logs_${old}`)).toBe("2");
      expect(await ok(dir, ["generate", "again"])).toBe("no changes\n");
      expect(
        await scalar(url, "select count(*) from okm_meta where id like 'retired:logs\\_%'"),
      ).toBe(String(standalone));
    });
  },
  240_000,
);

postgresTest(
  gate,
  "a standalone table with a child's name that OKM never recorded is still a difference",
  async () => {
    await open(async (dir, url) => {
      writeFileSync(join(dir, "schema.ts"), schemaText("logs", KEEP));
      await ok(dir, ["generate", "init"]);
      await ok(dir, ["migrate", "apply"]);
      const old = monthStart(-6).slice(0, 7).replace("-", "_");
      const sql = openPostgres(url);
      try {
        await sql.unsafe(`alter table logs detach partition logs_${old}`);
      } finally {
        await sql.end({ timeout: 5 });
      }
      const drift = await okm(dir, ["check"], ENV);
      expect(drift.code).toBe(1);
      expect(drift.stderr).toContain("OKM1520");
      expect(drift.stderr).toContain(`drop table "public"."logs_${old}"`);
    });
  },
  180_000,
);
