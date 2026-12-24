/**
 * The runtime and `okm migrate status` read `okm_history` in apply order.
 *
 * Release 1 provisions an empty database and records `provisioned@0001_init`.
 * Release 2 applies the expand migration `0002_add_display_name`. The
 * provision mark sorts after `0002_...` as text, so ordering by id read the
 * database as behind release 1 and `connect()` threw OKM1520 for a release
 * that the database is ahead of by expand only.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { schema, t, table } from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./okm-run.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const pg = JSON.stringify(join(root, "src/dialects/pg/index.ts"));
const migrate = JSON.stringify(join(root, "src/tooling/migrate/index.ts"));
const ENV = { NO_COLOR: "1" };

const release1 = schema({
  tables: [table("users", { id: t.integer().primaryKey(), name: t.text() })],
});

function users(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("users", { id: t.integer().primaryKey(), name: t.text()${extra} })] });\n`;
}

function config(url: string): string {
  return `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", database: ${JSON.stringify(url)} });\n`;
}

postgresTest(
  gate,
  "release 1 connects to a database release 2 expanded after release 1 provisioned it",
  async () => {
    const database = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-rollback-"));
    const catalog1 = mkdtempSync(join(tmpdir(), "okm-rollback-1-"));
    const checkout1 = mkdtempSync(join(tmpdir(), "okm-rollback-co1-"));
    try {
      writeFileSync(join(dir, "okmodel.config.ts"), config(database.url));
      writeFileSync(join(dir, "schema.ts"), users(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);
      expect((await okm(dir, ["build"], ENV)).code).toBe(0);
      cpSync(join(dir, ".okm"), catalog1, { recursive: true });
      // The release 1 checkout: its files stop at 0001_init.
      cpSync(dir, checkout1, { recursive: true });
      // Release 1: the empty database is provisioned from the head snapshot.
      const first = await okm(dir, ["migrate", "apply"], ENV);
      expect(first.code).toBe(0);

      // Release 2: an expand migration on top of the provision mark.
      writeFileSync(join(dir, "schema.ts"), users(", display_name: t.text().nullable()"));
      expect((await okm(dir, ["generate", "add_display_name"], ENV)).code).toBe(0);
      expect((await okm(dir, ["migrate", "apply"], ENV)).code).toBe(0);

      const sql = openPostgres(database.url);
      try {
        const ids = await sql.unsafe<{ migration_id: string }[]>(
          "select migration_id from okm_history order by applied_at, step_index",
        );
        expect(ids[0]?.migration_id).toBe("provisioned@0001_init");
        expect(ids.at(-1)?.migration_id).toBe("0002_add_display_name");
      } finally {
        await sql.end({ timeout: 5 });
      }

      // Release 1 comes back (a rollback). Status already calls this ahead by expand.
      const status = await okm(checkout1, ["migrate", "status"], ENV);
      expect(status.stdout).toContain("ahead by expand");

      const db = connect(database.url, { schema: release1, max: 1, catalogDir: catalog1 });
      try {
        await db.connected;
        const rows = await db.users.find({ limit: 1 });
        expect(rows).toEqual([]);
      } finally {
        await db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(catalog1, { recursive: true, force: true });
      rmSync(checkout1, { recursive: true, force: true });
      await database.close();
    }
  },
  60_000,
);
