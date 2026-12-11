/**
 * The closed loop for an imported Drizzle schema, on a real server.
 *
 * Import, `generate init`, `migrate apply`, `check`, `migrate verify`, a v2
 * column on rows that exist, then `pull` into an empty directory and `check`
 * there. The serial key gets ids at runtime and `numeric(12, 2)` and the
 * bigint mode survive the trip.
 */

import { expect } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { repoRoot } from "../scripts/root.js";
import { importDrizzle } from "../src/tooling/migrate/import-drizzle.js";
import { withProject, withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();
const root = repoRoot();

const DRIZZLE = `import { bigint, bigserial, integer, numeric, pgTable, serial, text } from "drizzle-orm/pg-core";

export const orders = pgTable("orders", {
  id: serial("id").primaryKey(),
  total: numeric("total", { precision: 12, scale: 2 }).notNull().default("0"),
  qty: bigint("qty", { mode: "number" }).notNull(),
  note: text("note"),
});

export const things = pgTable("things", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  n: integer("n"),
});
`;

const CONFIG = `import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.DATABASE_URL!,
});
`;

/** Imports `DRIZZLE` and returns the project files the import wrote. */
async function importedFiles(): Promise<Record<string, string>> {
  const cwd = mkdtempSync(join(root, ".okm-import-loop-"));
  try {
    writeFileSync(join(cwd, "schema.ts"), DRIZZLE);
    await importDrizzle(cwd, ["schema.ts", "--out", "adopted"]);
    const files: Record<string, string> = { "okmodel.config.ts": CONFIG };
    for (const entry of readdirSync(join(cwd, "adopted"), { recursive: true })) {
      const name = String(entry);
      if (name.endsWith(".ts")) {
        files[name] = readFileSync(join(cwd, "adopted", name), "utf8");
      }
    }
    return files;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

postgresTest(
  gate,
  "an imported serial key gets ids, a v2 column keeps the rows, and the pulled project checks ok",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const files = await importedFiles();
      expect(files["tables/orders.ts"]).toContain('t.integerIdentity({ generated: "byDefault" })');
      await withProject(database.url, files, async (project) => {
        for (const argv of [
          ["generate", "init"],
          ["migrate", "apply"],
          ["check"],
          ["migrate", "verify"],
        ]) {
          const ran = await project.run(argv);
          expect(ran.status, `${argv.join(" ")}: ${ran.out}`).toBe(0);
        }
        const v1 = await project.script(`import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema: app });
await db.connected;
const first = await db.orders.insert({ total: "12.50", qty: 3, note: "one" });
const second = await db.orders.insert({ total: "1.25", qty: 4 });
const thing = await db.things.insert({ n: 1 });
console.log(JSON.stringify({ first, second, thing }));
`);
        expect(v1.status, v1.out).toBe(0);
        const rows = JSON.parse(v1.out.split("\n").at(-1) ?? "{}") as {
          first: { id: number; total: string; qty: number };
          second: { id: number };
          thing: { id: number };
        };
        expect(rows.first).toMatchObject({ id: 1, total: "12.50", qty: 3 });
        expect(rows.second.id).toBe(2);
        expect(rows.thing.id).toBe(1);

        // v2: a column on a table that has rows.
        const path = join(project.dir, "tables/orders.ts");
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            "  note: t.text().nullable(),",
            "  note: t.text().nullable(),\n  tag: t.text().nullable(),",
          ),
        );
        const generated = await project.run(["generate"]);
        expect(generated.status, generated.out).toBe(0);
        expect((await project.run(["migrate", "apply"])).status).toBe(0);
        const v2 = await project.script(`import { connect } from "okmodel/pg/postgresjs";
import app from "./schema.ts";

await using db = connect(process.env.DATABASE_URL!, { schema: app });
await db.connected;
console.log(JSON.stringify(await db.orders.find({ orderBy: { id: "asc" }, limit: 10 })));
`);
        expect(JSON.parse(v2.out.split("\n").at(-1) ?? "[]")).toEqual([
          { id: 1, total: "12.50", qty: 3, note: "one", tag: null },
          { id: 2, total: "1.25", qty: 4, note: null, tag: null },
        ]);
      });
      await withPulledProject(database.url, async (pulled) => {
        expect(pulled.pull.status).toBe(0);
        const orders = pulled.pull.files["tables/orders.ts"] ?? "";
        expect(orders).toContain('t.integerIdentity({ generated: "byDefault" })');
        expect(orders).toContain("t.numeric(12, 2)");
        expect(pulled.pull.files["tables/things.ts"]).toContain(
          't.identity({ generated: "byDefault" })',
        );
        const check = await pulled.run(["check"]);
        expect(check.status, check.out).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  300_000,
);
