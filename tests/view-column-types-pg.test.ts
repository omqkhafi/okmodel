/**
 * A `find` or `aggregate` view declares the types okm wrote, and Postgres may report other
 * ones, such as `text` for `max` of a `varchar(20)`. The seal takes the server's. A `q.sql`
 * view declares the types its author wrote, so a different one is still OKM1020. The catalog
 * keeps the declared types either way, so its hash does not move.
 */

import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { cliProject, source } from "./cli-project.js";

const gate = await loadPostgresGate();

/** `.okm/catalog.hash` of {@link SCHEMA}, as `generate` wrote it before the seal changed. */
const HASH = "78f5b109741bdbe950afc9f4723ca72e6631c41a78380f04de18c94318b9c396";

const COLUMNS = ["tz", "ts", "at", "atz", "name", "price", "amount", "day"] as const;

const HEAD = `import { schema, sql, t, table } from ${source("dialects/pg/index.ts")};
import { materializedView, view } from ${source("dialects/pg/view/index.ts")};
const events = table("events", {
  id: t.identity(), tz: t.timestamptz(), ts: t.timestamp(), at: t.time(), atz: t.timetz(),
  name: t.varchar(20), price: t.numeric(10, 2), amount: t.integer(), day: t.date(),
});
`;

function aggregate(fn: string, columns: readonly string[]): string {
  const entries = columns.map((column) => `${column}_${fn}: { ${fn}: "${column}" }`);
  return `q.events.aggregate({ groupBy: ["id"], select: { ${entries.join(", ")} } })`;
}

const NUMBERS = ["price", "amount"];

const BODIES: Readonly<Record<string, string>> = {
  found: `q.events.find({ select: ${JSON.stringify(COLUMNS)} })`,
  grouped: `q.events.aggregate({ groupBy: ${JSON.stringify(COLUMNS)}, select: { rows: { count: true } } })`,
  least: aggregate("min", COLUMNS),
  most: aggregate("max", COLUMNS),
  summed: aggregate("sum", NUMBERS),
  averaged: aggregate("avg", NUMBERS),
  counted: aggregate("count", COLUMNS),
};

const SCHEMA = `${HEAD}
export default schema({ tables: [events], views: [
  ${Object.entries(BODIES)
    .flatMap(([name, body]) => [
      `view("${name}", { tables: [events] }, (q) => ${body})`,
      `materializedView("${name}_m", { tables: [events] }, (q) => ${body})`,
    ])
    .join(",\n  ")},
  view("typed", { tables: [events] }, (q) => q.sql({
    columns: [{ name: "tz", type: t.timestamptz() }],
    query: sql\`select "tz" from "events"\`,
  })),
] });
`;

postgresTest(
  gate,
  "find and aggregate views over any column type generate, apply, check, verify, and push",
  async () => {
    const database = await createIsolatedDatabase();
    const project = cliProject(database.url, SCHEMA);
    try {
      await project.ok("generate", "init");
      expect(readFileSync(join(project.dir, ".okm/catalog.hash"), "utf8").trim()).toBe(HASH);
      await project.ok("migrate", "apply");
      expect(await project.ok("check")).toEndWith("ok");
      await project.ok("migrate", "verify");
      expect(await project.ok("push")).toContain("no changes");
      // With a target, `generate` seals both catalogs against the server.
      expect(await project.ok("generate", "again")).toContain("no changes");
    } finally {
      project.remove();
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "a q.sql view that declares another type than the query returns is OKM1020",
  async () => {
    const database = await createIsolatedDatabase();
    const wrong = `${HEAD}
export default schema({ tables: [events], views: [
  view("typed", { tables: [events] }, (q) => q.sql({
    columns: [{ name: "rows", type: t.text() }],
    query: sql\`select count(*) as "rows" from "events"\`,
  })),
] });
`;
    const project = cliProject(database.url, wrong);
    try {
      for (const command of [["generate", "init"], ["push"], ["check"]]) {
        if (command[0] === "generate") {
          await project.ok(...command);
          continue;
        }
        const refused = await project.fails(...command);
        expect(refused).toContain("OKM1020");
        expect(refused).toContain("View typed declares rows:text");
      }
    } finally {
      project.remove();
      await database.close();
    }
  },
  240_000,
);
