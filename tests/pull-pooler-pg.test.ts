/**
 * `okm pull` refuses a transaction pooler and takes `--allow-pooler` (FX7 item 2).
 *
 * Pull reads the catalog and creates a scratch schema on one connection, so it relies on session
 * state a transaction pooler may hand to another client. It makes the same check as `okm seed`
 * and `okm migrate check`: OKM1854 for a pooler URL, the escape hatch `--allow-pooler`, and no
 * change for a direct URL.
 *
 * A missing `pgbouncer` binary fails these tests where `OKM_REQUIRE_POOLER=1` (the CI pooler job)
 * and is a printed skip elsewhere.
 */

import { expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { schema, t, table } from "../src/dialects/pg/index.js";
import { pullProject } from "../src/tooling/migrate/pull.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { repoRoot } from "../scripts/root.js";
import { poolerGate, poolerRegistration, withPgbouncer } from "./pgbouncer.js";

const gate = await loadPostgresGate();
const pooler = await poolerGate();

const notes = table("notes", { id: t.identity(), title: t.text() });
const app = schema({ tables: [notes] });

function project(url: string, extra = ""): string {
  const cwd = mkdtempSync(join(repoRoot(), ".okm-pull-"));
  writeFileSync(
    join(cwd, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  tables: "./tables",
  database: ${JSON.stringify(url)},${extra}
});
`,
  );
  return cwd;
}

async function refusal(run: Promise<unknown>): Promise<OkmError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof OkmError) return error;
    throw error;
  }
  throw new Error("okm pull should have refused");
}

poolerRegistration(pooler, "okm pull behind a pooler", () => {
  postgresTest(
    gate,
    "okm pull refuses a PgBouncer URL without --allow-pooler and runs with it",
    async () => {
      await withPostgresSchema(async (admin, name) => {
        for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
        await withPgbouncer(
          0,
          async (poolerUrl) => {
            const dirs: string[] = [];
            try {
              const refused = project(poolerUrl);
              dirs.push(refused);
              const error = await refusal(pullProject(refused, ["--schema", name]));
              expect(error.code).toBe("OKM1854");
              expect(error.message).toContain("pooler");
              expect(error.fix.summary).toContain("direct");
              // Nothing was written before the refusal.
              expect(() => readFileSync(join(refused, "schema.ts"))).toThrow();

              const flagged = project(poolerUrl);
              dirs.push(flagged);
              const pulled = await pullProject(flagged, ["--schema", name, "--allow-pooler"]);
              expect(pulled.text).toContain("pulled 1 table");
              expect(readFileSync(join(flagged, "schema.ts"), "utf8")).toContain("notes");

              const configured = project(poolerUrl, "\n  allowPooler: true,");
              dirs.push(configured);
              await pullProject(configured, ["--schema", name]);
            } finally {
              for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
            }
          },
          { poolSize: 2 },
        );
      });
    },
    60_000,
  );
});

postgresTest(
  gate,
  "okm pull on a direct URL is unchanged",
  async () => {
    await withPostgresSchema(async (admin, name) => {
      for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
      const cwd = project(primaryUrl());
      try {
        const pulled = await pullProject(cwd, ["--schema", name]);
        expect(pulled.text).toContain("pulled 1 table");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  },
  60_000,
);
