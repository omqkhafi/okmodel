/**
 * `okm import drizzle` keeps the column type a Drizzle builder names.
 *
 * `numeric(12, 2)` was left out as "no builder", `serial` became a plain
 * `t.integer()` with no default, and `bigint({ mode: "number" })` became the
 * string-mode `t.bigint()`. Each test imports one column and reads the table file.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "../scripts/root.js";
import { importDrizzle } from "../src/tooling/migrate/import-drizzle.js";

const root = repoRoot();

/** Imports one Drizzle table and returns the table file and the report. */
async function importColumns(
  columns: string,
  primary = "id: integer('id').primaryKey(),",
): Promise<{ readonly table: string; readonly report: string }> {
  const cwd = mkdtempSync(join(root, ".okm-import-types-"));
  try {
    writeFileSync(
      join(cwd, "schema.ts"),
      `import { bigint, bigserial, integer, numeric, pgTable, serial, smallserial } from "drizzle-orm/pg-core";

export const items = pgTable("items", {
  ${primary}
  ${columns}
});
`,
    );
    const imported = await importDrizzle(cwd, ["schema.ts", "--out", "out"]);
    return { table: readFileSync(join(cwd, "out/tables/items.ts"), "utf8"), report: imported.text };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("import drizzle writes numeric(12, 2) as t.numeric(12, 2)", async () => {
  const { table, report } = await importColumns(
    "total: numeric('total', { precision: 12, scale: 2 }).notNull(),",
  );
  expect(table).toContain("total: t.numeric(12, 2),");
  expect(report).not.toContain("no builder");
});

test("import drizzle writes serial as a by default integer identity key", async () => {
  const { table } = await importColumns("", "id: serial('id').primaryKey(),");
  expect(table).toContain('id: t.integerIdentity({ generated: "byDefault" }),');
});

test("import drizzle writes bigserial as a by default bigint identity key", async () => {
  const { table } = await importColumns(
    "",
    "id: bigserial('id', { mode: 'number' }).primaryKey(),",
  );
  expect(table).toContain('id: t.identity({ as: "number", generated: "byDefault" }),');
});

test("import drizzle keeps a smallserial and a serial that is not the key as sequence columns", async () => {
  const { table, report } = await importColumns("small: smallserial('small'), n: serial('n'),");
  expect(table).toContain('small: sequence("items_small_seq", { as: "smallint" }).column(),');
  expect(table).toContain('n: sequence("items_n_seq", { as: "integer" }).column(),');
  expect(report).not.toContain("not imported\n  columns");
});

test("import drizzle writes bigint mode number as as: number", async () => {
  const { table } = await importColumns("qty: bigint('qty', { mode: 'number' }).notNull(),");
  expect(table).toContain('qty: t.bigint({ as: "number" }),');
});

test("import drizzle writes bigint mode bigint as as: bigint", async () => {
  const { table } = await importColumns("qty: bigint('qty', { mode: 'bigint' }).notNull(),");
  expect(table).toContain('qty: t.bigint({ as: "bigint" }),');
});
