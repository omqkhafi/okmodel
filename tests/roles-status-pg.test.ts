/**
 * `okm roles status` after a clean `roles apply` and `migrate apply`.
 *
 * It said OKM1914 "A managed role has an attribute this config does not allow" and named neither the
 * role nor the attribute. The attribute was `owns a table`, which was true of the migration role
 * by design. The migration role owns what it creates, so that is not a finding. Any other
 * managed role that owns a table still is, and the message and `--json` now name both.
 */

import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { quoteIdent } from "../src/dialects/pg/quote.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { run } from "../src/tooling/migrate/commands.js";

const gate = await loadPostgresGate();
const root = join(import.meta.dir, "..");

/** A migration role that owns its table, an app role that does not, and the config that names them. */
async function withRoles(
  appOwnsATable: boolean,
  body: (cwd: string, names: { migrate: string; app: string }) => Promise<void>,
): Promise<void> {
  const suffix = randomBytes(4).toString("hex");
  const names = { migrate: `okm_st_mig_${suffix}`, app: `okm_st_app_${suffix}` };
  const database = await createIsolatedDatabase();
  const sql = openPostgres(database.url);
  const cwd = mkdtempSync(join(tmpdir(), "okm-roles-status-"));
  try {
    await sql.unsafe(`create role ${quoteIdent(names.migrate)} nologin`);
    await sql.unsafe(`create role ${quoteIdent(names.app)} nologin`);
    await sql.unsafe(`create table owned_by_migrate (id int primary key)`);
    await sql.unsafe(`alter table owned_by_migrate owner to ${quoteIdent(names.migrate)}`);
    if (appOwnsATable) {
      await sql.unsafe(`create table owned_by_app (id int primary key)`);
      await sql.unsafe(`alter table owned_by_app owner to ${quoteIdent(names.app)}`);
    }
    writeFileSync(
      join(cwd, "okmodel.config.ts"),
      [
        `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
        "export default defineConfig({",
        '  schema: "./schema.ts",',
        `  database: ${JSON.stringify(database.url)},`,
        `  roles: { migration: { name: ${JSON.stringify(names.migrate)} }, app: { name: ${JSON.stringify(names.app)} } },`,
        "});",
        "",
      ].join("\n"),
    );
    await body(cwd, names);
  } finally {
    await sql.end({ timeout: 5 });
    await database.close();
    rmSync(cwd, { recursive: true, force: true });
    const cleanup = openPostgres();
    try {
      for (const name of [names.migrate, names.app]) {
        await cleanup.unsafe(`drop role if exists ${quoteIdent(name)}`);
      }
    } finally {
      await cleanup.end({ timeout: 5 });
    }
  }
}

postgresTest(
  gate,
  "roles status is ok when the migration role owns the tables it created",
  async () => {
    await withRoles(false, async (cwd, names) => {
      let out = "";
      await run(["roles", "status"], { cwd, stdout: (text) => (out += text) });
      expect(out).toContain(`managed ${names.migrate} exists true`);
      expect(out).not.toContain("strict");
    });
  },
  120_000,
);

postgresTest(
  gate,
  "roles status names the role and the attribute when an app role owns a table",
  async () => {
    await withRoles(true, async (cwd, names) => {
      let failure: unknown;
      try {
        await run(["roles", "status"], { cwd, stdout: () => undefined });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(OkmError);
      const error = failure as OkmError;
      expect(error.code).toBe("OKM1914");
      expect(error.message).toContain(names.app);
      expect(error.message).toContain("owns a table");
      expect(error.message).not.toContain(names.migrate);
    });
  },
  120_000,
);
