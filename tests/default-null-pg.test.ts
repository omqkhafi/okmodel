/**
 * `.default(null)` on a nullable column settles on a real server for every column type.
 *
 * Each type is the closed loop with a row at v1 and a v2 that adds the nullable column with
 * `.default(null)`: `generate init`, `migrate apply`, `seed`, `generate`, `migrate apply`, `check`,
 * `migrate verify`, `pull`, `check` on the pulled project, and a baseline on it. The server stores no
 * default, the stored row reads null, and the pulled file declares the column as nullable with no
 * default.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop } from "./closed-loop.js";

const gate = await loadPostgresGate();

const TYPES = ["timestamptz", "timestamp", "date", "text", "integer", "jsonb", "uuid"] as const;

function program(type: (typeof TYPES)[number] | undefined): string {
  const column = type === undefined ? "" : `\n  extra: t.${type}().nullable().default(null),`;
  return `import { schema, table, t } from "okmodel/pg";

const things = table("things", { id: t.integer().primaryKey(),${column} });
export default schema({ tables: [things] });
`;
}

for (const type of TYPES) {
  postgresTest(
    gate,
    `${type}: .default(null) on a nullable column applies, checks ok, and pulls back with no default`,
    async () => {
      const database = await createIsolatedDatabase();
      try {
        const outcome = await closedLoop(program(undefined), database.url, {
          baseline: true,
          evolve: { seed: ["insert into things (id) values (1)"], next: program(type) },
        });
        if (outcome.kind !== "passed") {
          throw new Error(
            `closed loop ${outcome.kind}${"step" in outcome ? ` at ${outcome.step}` : ""}: ${"detail" in outcome ? outcome.detail : ""}`,
          );
        }
        const sql = openPostgres(database.url);
        try {
          const [column] = await sql.unsafe(
            "select column_default as def, is_nullable as nullable from information_schema.columns where table_name = 'things' and column_name = 'extra'",
          );
          expect(column?.def).toBeNull();
          expect(column?.nullable).toBe("YES");
          const [row] = await sql.unsafe("select extra from things where id = 1");
          expect(row?.extra).toBeNull();
        } finally {
          await sql.end({ timeout: 5 });
        }
        const things = Object.entries(outcome.pulled).find(([path]) => path.endsWith("things.ts"));
        expect(things?.[1]).toContain(`extra: t.${type}().nullable()`);
        expect(things?.[1]).not.toMatch(/default/i);
      } finally {
        await database.close();
      }
    },
    240_000,
  );
}
