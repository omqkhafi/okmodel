/**
 * `okm import drizzle` reads a check expression on both Drizzle lines.
 *
 * Drizzle 0.45 keeps the text of a `sql` template in a string array. 1.0.0-rc keeps it as a
 * string, and the importer listed every check as "could not be read" and wrote none.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { importDrizzle } from "../src/tooling/migrate/import-drizzle.js";
import { DRIZZLE_FLAVORS, withDrizzleProject } from "./drizzle-flavors.js";

const SCHEMA = `import { sql } from "drizzle-orm";
import { check, integer, pgTable, text } from "drizzle-orm/pg-core";

export const items = pgTable(
  "items",
  {
    id: integer("id").primaryKey(),
    name: text("name").notNull(),
    qty: integer("qty").notNull(),
  },
  (t) => [
    check("items_name_len", sql\`length(\${t.name}) > 0\`),
    check("items_qty_positive", sql\`\${t.qty} > 0\`),
  ],
);
`;

for (const flavor of DRIZZLE_FLAVORS) {
  test(`import drizzle ${flavor.label} writes a check expression`, async () => {
    await withDrizzleProject(flavor, { "schema.ts": SCHEMA }, async (cwd) => {
      const result = await importDrizzle(cwd, ["schema.ts", "--out", "out"]);
      expect(result.skipped.filter((item) => item.kind === "constraint")).toEqual([]);
      const items = readFileSync(join(cwd, "out", "tables", "items.ts"), "utf8");
      expect(items).toContain("length(");
      expect(items).toContain("> 0");
      expect(items).toContain("items_name_len");
      expect(items).toContain("items_qty_positive");
    });
  }, 60_000);
}

for (const flavor of DRIZZLE_FLAVORS) {
  test(`import drizzle ${flavor.label} does not write a bound parameter as SQL text`, async () => {
    const schema = SCHEMA.replace("sql`${t.qty} > 0`", 'sql`${t.name} <> ${"abc"}`');
    await withDrizzleProject(flavor, { "schema.ts": schema }, async (cwd) => {
      const result = await importDrizzle(cwd, ["schema.ts", "--out", "out"]);
      const skipped = result.skipped.filter((item) => item.kind === "constraint");
      expect(skipped.map((item) => item.label)).toEqual(["items.items_qty_positive"]);
      const items = readFileSync(join(cwd, "out", "tables", "items.ts"), "utf8");
      expect(items).not.toContain("abc");
    });
  }, 60_000);
}
