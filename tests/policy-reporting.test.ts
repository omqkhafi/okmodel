/**
 * The reporting role on a policy with no `to`, without a database.
 *
 * `connect()` does not know the roles config. The hash it compares must not move when the
 * config adds `roles.reporting` to a policy.
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import { runOkm } from "./okm-run.js";

const root = repoRoot();
const source = (path: string): string => JSON.stringify(join(root, "src", path));

/** `to` is the text of the policy's `to` field, with its comma, or nothing. */
function schemaText(to: string): string {
  return `import { schema, table, t } from ${source("dialects/pg/index.ts")};
import ${source("dialects/pg/policy.ts")};
export default schema({ tables: [
  table("notes", { id: t.integer().primaryKey() }, { policies: () => ({ own: { for: "select", ${to}using: { id: 1 } } }) }),
] });
`;
}

async function okm(dir: string, args: readonly string[]): Promise<string> {
  const ran = await runOkm(dir, args);
  expect(ran.status, `okm ${args.join(" ")}\n${ran.out}`).toBe(0);
  return ran.out;
}

function config(dir: string, reporting: boolean): void {
  writeFileSync(
    join(dir, "okmodel.config.ts"),
    `import { defineConfig } from ${source("tooling/migrate/index.ts")};
export default defineConfig({ schema: "./schema.ts", migrations: "./migrations", roles: { migration: { name: "mig" }, app: { name: "app" }${reporting ? ', reporting: { name: "viewer" }' : ""} } });
`,
  );
}

test("the startup hash is the schema's, with or without a reporting role", async () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-reporting-hash-"));
  try {
    writeFileSync(join(dir, "schema.ts"), schemaText(""));
    const built = (await import(join(dir, "schema.ts"))) as { default: { catalog: never } };
    const expected = catalogHash(built.default.catalog);
    for (const reporting of [false, true]) {
      config(dir, reporting);
      await okm(dir, ["build"]);
      expect(readFileSync(join(dir, ".okm/catalog.hash"), "utf8").trim()).toBe(expected);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writing no to in place of to: ["app", "reporting"] stores a migration with no SQL', async () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-reporting-stored-"));
  const migrations = join(dir, "migrations");
  const latest = (suffix: string): string =>
    readFileSync(
      join(
        migrations,
        readdirSync(migrations)
          .filter((file) => file.endsWith(suffix))
          .sort()
          .at(-1)!,
      ),
      "utf8",
    );
  try {
    mkdirSync(migrations);
    config(dir, true);
    writeFileSync(join(dir, "schema.ts"), schemaText('to: ["app", "reporting"], '));
    await okm(dir, ["generate", "init"]);
    expect(latest(".catalog.json")).not.toContain('"reader"');
    writeFileSync(join(dir, "schema.ts"), schemaText(""));
    await okm(dir, ["generate", "implicit"]);
    expect(latest(".sql")).not.toContain("policy");
    expect(latest(".catalog.json")).toContain('"reader":"viewer"');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
