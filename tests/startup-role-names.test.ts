/**
 * The startup hash of a project whose roles config changes the catalog, without a database.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import {
  catalogHash,
  parseCatalog,
  serializeCatalog,
  startupHash,
} from "../src/contracts/catalog/document.js";
import { runOkm } from "./okm-run.js";

const root = repoRoot();
const source = (path: string): string => JSON.stringify(join(root, "src", path));

test("configured names are in the snapshot and not in the startup hash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-startup-names-"));
  try {
    writeFileSync(
      join(dir, "schema.ts"),
      `import { schema, table, t } from ${source("dialects/pg/index.ts")};
import ${source("dialects/pg/policy.ts")};
import { Guard, guardDdl } from ${source("dialects/pg/event/index.ts")};
export default schema({
  tables: [table("notes", { id: t.integer().primaryKey() }, { policies: () => ({ own: { to: "app", using: { id: 1 } } }) })],
  triggers: [guardDdl({ block: Guard.roles, allow: ["migration"] })],
});
`,
    );
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${source("tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", roles: { migration: { name: "owner_x" }, app: { name: "web_x" } } });
`,
    );
    const ran = await runOkm(dir, ["generate", "init"]);
    expect(ran.status, ran.out).toBe(0);
    const file = readdirSync(join(dir, "migrations")).find((name) =>
      name.endsWith(".catalog.json"),
    )!;
    const text = readFileSync(join(dir, "migrations", file), "utf8");
    const stored = parseCatalog(text);
    expect(serializeCatalog(stored)).toBe(text);
    expect(text).toContain('"roleKeys":["app"]');
    expect(text).toContain("{okm_role:migration}");
    expect(text).toContain("'owner_x'");
    const built = (await import(join(dir, "schema.ts"))) as { default: { catalog: never } };
    expect(startupHash(stored)).toBe(catalogHash(built.default.catalog));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
