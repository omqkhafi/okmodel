/**
 * Ctrl+D at a question `okm generate` asks is a cancellation, not a bug.
 *
 * A real pseudo-terminal answers y to "Allow it?" and then ends the input at
 * the reason prompt. The run stops, writes nothing, and does not print the
 * line that marks an unexpected failure.
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { hasPty, okm, okmPty, stripAnsi } from "./cli-output-harness.js";

const gate = await loadPostgresGate();
const root = repoRoot();
const CTRL_D = "\u0004";

function schemaText(columns: readonly string[]): string {
  return [
    `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};`,
    'export const app = schema({ tables: [table("tasks", {',
    "  id: t.integer().primaryKey(),",
    ...columns.map((name) => `  ${name}: t.text().nullable(),`),
    "})] });",
    "",
  ].join("\n");
}

function configText(database: string): string {
  return [
    `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};`,
    "export default defineConfig({",
    '  schema: "./schema.ts",',
    `  database: ${JSON.stringify(database)},`,
    "});",
    "",
  ].join("\n");
}

async function cancelledAt(answers: readonly string[]): Promise<void> {
  const database = await createIsolatedDatabase();
  const cwd = mkdtempSync(join(tmpdir(), "okm-generate-cancel-"));
  try {
    writeFileSync(join(cwd, "okmodel.config.ts"), configText(database.url));
    writeFileSync(join(cwd, "schema.ts"), schemaText(["note"]));
    expect(okm(cwd, ["generate", "init"]).code).toBe(0);
    expect(okm(cwd, ["migrate", "apply"]).code).toBe(0);
    writeFileSync(join(cwd, "schema.ts"), schemaText([]));
    const before = readdirSync(join(cwd, "migrations")).sort();
    const ran = await okmPty(cwd, ["generate", "drop_note"], { answers });
    const output = stripAnsi(ran.output);
    expect(output).toContain("Allow it? [y/N]");
    expect(output).not.toContain("I did not expect this");
    expect(output).not.toContain("Aborted with Ctrl+D");
    expect(output).toContain("error cancelled: Cancelled at the prompt. Nothing was written.");
    expect(ran.code).toBe(1);
    expect(readdirSync(join(cwd, "migrations")).sort()).toEqual(before);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    await database.close();
  }
}

postgresTest(
  gate,
  "Ctrl+D at the reason prompt is a cancellation and writes nothing",
  async () => {
    if (!hasPty) return;
    await cancelledAt(["y", CTRL_D]);
  },
  120_000,
);

postgresTest(
  gate,
  "Ctrl+D at the Allow it? prompt is a cancellation and writes nothing",
  async () => {
    if (!hasPty) return;
    await cancelledAt([CTRL_D]);
  },
  120_000,
);
