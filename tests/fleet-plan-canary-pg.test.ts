/**
 * A fleet plan applied after a canary wave, on two real databases.
 *
 * The canary database reaches the plan's end state before the plan is applied.
 * The plan skips it. A database that changed after the plan was written is
 * still OKM1933. Ids read the same in status, in the plan, and in the apply log.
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
const ENV = { NO_COLOR: "1" };

function notes(extra: string): string {
  return `import { schema, table, t } from ${pg};\nexport const app = schema({ tables: [table("notes", { id: t.integer().primaryKey(), title: t.text()${extra} })] });\n`;
}

async function sqlOn(url: string, text: string): Promise<void> {
  const sql = openPostgres(url);
  try {
    await sql.unsafe(text);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function rows(text: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const cells = line.split("\t");
    const name = cells[0];
    if (name === "acme" || name === "beta") found.set(name, cells);
  }
  return found;
}

postgresTest(
  gate,
  "a fleet plan applied after the canary skips the canary and applies the rest, and a changed target is OKM1933",
  async () => {
    const acme = await createIsolatedDatabase();
    const beta = await createIsolatedDatabase();
    const dir = mkdtempSync(join(tmpdir(), "okm-fleet-canary-"));
    try {
      const targets = [
        { name: "acme", url: acme.url },
        { name: "beta", url: beta.url },
      ];
      const record: Record<string, { url: string }> = {};
      for (const target of targets) record[target.name] = { url: target.url };
      writeFileSync(
        join(dir, "okmodel.config.ts"),
        `import { defineConfig } from ${migrate};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations", fleet: { targets: ${JSON.stringify(record)}, canary: 1 } });\n`,
      );
      writeFileSync(join(dir, "schema.ts"), notes(""));
      expect((await okm(dir, ["generate", "init"], ENV)).code).toBe(0);

      expect(
        (await okm(dir, ["migrate", "plan", "--fleet", "--out", "fleet.plan.json"], ENV)).code,
      ).toBe(0);
      const plan = JSON.parse(readFileSync(join(dir, "fleet.plan.json"), "utf8")) as {
        canary: string;
      };
      const canary = plan.canary;
      const other = canary === "acme" ? "beta" : "acme";
      const wave = await okm(dir, ["migrate", "apply", "--fleet", "--group", "canary"], ENV);
      expect(wave.code).toBe(0);
      expect(wave.stdout).toContain(`${canary}  applied`);

      const rest = await okm(
        dir,
        ["migrate", "apply", "--fleet", "--plan-file", "fleet.plan.json"],
        ENV,
      );
      expect(rest.stderr + rest.stdout).not.toContain("OKM1933");
      expect(rest.code).toBe(0);
      expect(rest.stdout).toContain(`${canary}  skipped, already applied`);
      expect(rest.stdout).toContain(`${other}  applied`);

      const status = await okm(dir, ["migrate", "status", "--fleet"], ENV);
      expect(status.stdout).not.toContain("provisioned@");
      expect(rows(status.stdout).get("acme")?.at(-1)).toBe("0001_init");
      expect(rows(status.stdout).get("beta")?.at(-1)).toBe("0001_init");

      // A second round: the plan sees both at 0001 and one change after it.
      writeFileSync(join(dir, "schema.ts"), notes(", body: t.text().nullable()"));
      expect((await okm(dir, ["generate", "body"], ENV)).code).toBe(0);
      expect(
        (await okm(dir, ["migrate", "plan", "--fleet", "--out", "second.plan.json"], ENV)).code,
      ).toBe(0);
      const second = JSON.parse(readFileSync(join(dir, "second.plan.json"), "utf8")) as {
        canary: string;
      };
      expect((await okm(dir, ["migrate", "apply", "--fleet", "--group", "canary"], ENV)).code).toBe(
        0,
      );
      const changed = second.canary === "acme" ? beta : acme;
      await sqlOn(
        changed.url,
        "update okm_meta set catalog_hash = 'changed after the plan' where id = 'head'",
      );
      const refused = await okm(
        dir,
        ["migrate", "apply", "--fleet", "--plan-file", "second.plan.json"],
        ENV,
      );
      expect(refused.code).toBe(1);
      expect(refused.stdout).toContain("OKM1933");
      expect(refused.stdout).toContain(
        `${second.canary === "acme" ? "beta" : "acme"}  failed OKM1933`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await acme.close();
      await beta.close();
    }
  },
  240_000,
);
