/**
 * `okm migrate plan` on a database made by `okm push`.
 *
 * Push records its own history and apply does not replay the migration files
 * there, so the plan prints no steps. A database that nothing has applied yet
 * still lists the file it would install.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const ENV = { NO_COLOR: "1" };

postgresTest(
  gate,
  "migrate plan prints no steps on a database made by okm push, and the file on one nothing applied",
  async () => {
    const pushed = await createIsolatedDatabase();
    const fresh = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-plan-pushed-"));
    try {
      writeFileSync(
        join(dir, "schema.ts"),
        `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};\nexport const app = schema({ tables: [table("notes", { id: t.integer().primaryKey(), title: t.text() })] });\n`,
      );
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", targets: { pushed: ${JSON.stringify(pushed.url)}, fresh: ${JSON.stringify(fresh.url)} } });\n`,
      );
      expect((await okm(dir, ["push", "--target", "pushed"], ENV)).code).toBe(0);
      const sql = openPostgres(pushed.url);
      try {
        const rows = (await sql.unsafe(
          "select string_agg(migration_id, ',') as ids from okm_history",
        )) as unknown as { ids: string }[];
        expect(rows[0]?.ids).toBe("push-1");
      } finally {
        await sql.end({ timeout: 5 });
      }
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);

      const onPushed = await okm(dir, ["migrate", "plan", "--target", "pushed"], ENV);
      expect(onPushed.code).toBe(0);
      expect(onPushed.stdout).toContain("-- no steps");
      expect(onPushed.stdout).not.toContain("create table");

      const onFresh = await okm(dir, ["migrate", "plan", "--target", "fresh"], ENV);
      expect(onFresh.code).toBe(0);
      expect(onFresh.stdout).toContain("create table");
      expect(onFresh.stdout).not.toContain("-- no steps");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await pushed.close();
      await fresh.close();
    }
  },
  120_000,
);
