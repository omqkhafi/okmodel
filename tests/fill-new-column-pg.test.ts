/**
 * `--fill` on a column that does not exist on the target yet.
 *
 * The check reads the target before the migration is written. For an added
 * column every existing row is empty, so the check cannot name the column.
 * The proof is the full flow on real rows: generate, apply, check, and a
 * SIGKILL in the middle of the backfill that the next apply resumes.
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
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const bin = join(root, "src/tooling/cli.ts");
const ENV = { NO_COLOR: "1" };

function events(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("events", {\n  id: t.integer().primaryKey(),\n  kind: t.text(),\n${extra}})] });\n`;
}

function project(url: string, backfill = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-fill-new-"));
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)}${backfill} });\n`,
  );
  writeFileSync(join(dir, "schema.ts"), events(""));
  return dir;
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

const DIGEST = "select md5(string_agg(row(id, kind)::text, ',' order by id)) from events";

postgresTest(
  gate,
  "a --fill on a new required column checks the expression, applies, and keeps the rows",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = project(database.url);
    try {
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      await query(
        database.url,
        "insert into events (id, kind) select g, 'k' || g from generate_series(1, 499) g",
      );
      const digest = await query(database.url, DIGEST);
      writeFileSync(join(dir, "schema.ts"), events("  digest: t.text(),\n"));
      const refused = await okm(dir, ["generate", "add_digest"], ENV);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1525");
      expect(refused.stderr).toContain("events.digest has 499 rows with no value.");
      expect(refused.stderr).not.toContain("I did not expect this");
      const made = await okm(dir, ["generate", "add_digest", "--fill", "events.digest='x'"], ENV);
      expect(made.stderr + made.stdout).not.toContain("I did not expect this");
      expect(made.code).toBe(0);
      const file = readFileSync(join(dir, "migrations", "0002_add_digest.sql"), "utf8");
      expect(file).toContain('add column "digest" text');
      expect(file).toContain("check");
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      expect(await query(database.url, "select count(*) from events where digest = 'x'")).toBe(
        "499",
      );
      expect(
        await query(
          database.url,
          "select is_nullable from information_schema.columns where table_name = 'events' and column_name = 'digest'",
        ),
      ).toBe("NO");
      expect(
        await query(
          database.url,
          "select count(*) from pg_constraint where conrelid = 'events'::regclass and contype = 'c'",
        ),
      ).toBe("0");
      expect(await query(database.url, DIGEST)).toBe(digest);
      expect((await okm(dir, ["check"], ENV)).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "a SIGKILL during the backfill of a new required column resumes on the next apply",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = project(database.url, ", backfill: { batchSize: 500, pause: 150 }");
    try {
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      await query(
        database.url,
        "insert into events (id, kind) select g, 'k' || g from generate_series(1, 20000) g",
      );
      const digest = await query(database.url, DIGEST);
      writeFileSync(join(dir, "schema.ts"), events("  digest: t.text(),\n"));
      const made = await okm(
        dir,
        ["generate", "add_digest", "--fill", "events.digest='x' || id"],
        ENV,
      );
      expect(made.code).toBe(0);
      // A real process: it is killed with SIGKILL in the middle of the backfill.
      const proc = Bun.spawn(["bun", bin, "migrate", "apply"], {
        cwd: dir,
        env: { ...process.env, ...ENV },
        stdout: "pipe",
        stderr: "pipe",
      });
      let killed = false;
      for (let attempt = 0; attempt < 200 && !killed; attempt += 1) {
        await Bun.sleep(100);
        const touched = await query(
          database.url,
          "select coalesce((select rows_touched::text from okm_backfill where state = 'running' limit 1), '0')",
        ).catch(() => "0");
        if (Number(touched) > 0) {
          proc.kill("SIGKILL");
          killed = true;
        }
      }
      expect(killed).toBe(true);
      await proc.exited;
      const partial = Number(
        await query(database.url, "select count(*) from events where digest is not null"),
      );
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(20000);
      const resumed = await okm(dir, ["migrate", "apply"], ENV);
      expect(resumed.stderr).not.toContain("error");
      expect(resumed.code).toBe(0);
      expect(
        await query(database.url, "select count(*) from events where digest = 'x' || id"),
      ).toBe("20000");
      expect(await query(database.url, DIGEST)).toBe(digest);
      expect((await okm(dir, ["check"], ENV)).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  180_000,
);

postgresTest(
  gate,
  "a fill expression that outlasts the statement timeout is OKM1937 and names the expression",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = project(database.url);
    try {
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);
      await query(
        database.url,
        "insert into events (id, kind) select g, 'k' || g from generate_series(1, 10) g",
      );
      writeFileSync(join(dir, "schema.ts"), events("  digest: t.text(),\n"));
      const slow = "(select pg_sleep(5))::text";
      const refused = await okm(
        dir,
        ["generate", "add_digest", "--fill", `events.digest=${slow}`],
        ENV,
      );
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("OKM1937");
      expect(refused.stderr).toContain(slow);
      expect(refused.stderr).toContain("2 s");
      expect(refused.stderr).not.toContain("I did not expect this");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);
