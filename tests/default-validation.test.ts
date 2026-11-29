/**
 * A default the column cannot write as SQL is refused once, where defaults
 * compile, with the table and the column in the message.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { schema, table, t } from "../src/dialects/pg/index.js";
import { repoRoot } from "../scripts/root.js";
import { okm } from "./cli-output-harness.js";

const root = repoRoot();

test("a bigint default is OKM1060 and names the table and the column", () => {
  const ledgers = table("ledgers", {
    id: t.integer().primaryKey(),
    total: t.bigint().default(0n as never),
  });
  let caught: unknown;
  try {
    void schema({ tables: [ledgers] }).catalog;
  } catch (error) {
    caught = error;
  }
  const refusal = OkmError.from(caught);
  expect(refusal.code).toBe("OKM1060");
  expect(refusal.message).toContain("ledgers.total has a default of type bigint, not SQL text.");
});

test("every command that reads the schema reports it instead of an internal TypeError", () => {
  const dir = mkdtempSync(join(tmpdir(), "okm-default-"));
  try {
    writeFileSync(
      join(dir, "schema.ts"),
      `import { schema, table, t } from ${JSON.stringify(join(root, "src/dialects/pg/index.ts"))};\nexport const app = schema({ tables: [table("ledgers", { id: t.integer().primaryKey(), total: t.bigint().default(0n as never) })] });\n`,
    );
    writeFileSync(
      join(dir, "okmodel.config.ts"),
      `import { defineConfig } from ${JSON.stringify(join(root, "src/tooling/migrate/index.ts"))};\nexport default defineConfig({ schema: "./schema.ts", migrations: "./migrations" });\n`,
    );
    for (const args of [
      ["generate", "init"],
      ["migrate", "plan", "init"],
      ["check"],
      ["doctor"],
      ["build"],
    ]) {
      const ran = okm(dir, args, { NO_COLOR: "1" });
      expect(ran.code, args.join(" ")).toBe(1);
      expect(ran.stderr, args.join(" ")).toContain("OKM1060");
      expect(ran.stderr, args.join(" ")).toContain("ledgers.total");
      expect(ran.stderr, args.join(" ")).not.toContain("is not a function");
      expect(ran.stderr, args.join(" ")).not.toContain("I did not expect this");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
