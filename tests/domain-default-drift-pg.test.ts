/**
 * A default on a domain-typed column that changes is seen by `okm check`.
 *
 * `alter column set default` on a column whose type is a domain is a change of the default, not of the
 * type. The schema changing it applies and checks clean. The database changing it by hand is OKM1520.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

function program(fallback: string): string {
  return `import { schema, table, t, sql } from "okmodel/pg";

const items = table("items", {
  id: t.identity(),
  n: t.domain("positive", t.integer(), sql\`((VALUE > 0))\`)${fallback},
});

export default schema({ tables: [items] });
`;
}

postgresTest(
  gate,
  "changing the default of a domain-typed column in the schema applies, keeps the rows, and checks clean",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(program(".default(1)"), database.url, {
        baseline: true,
        evolve: {
          seed: [`insert into items (n) values (7), (8)`],
          next: program(".default(2)"),
          between: [["migrate", "plan"]],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(outcome.outputs["between migrate plan"]).toContain("set default");
      const sql = openPostgres(database.url);
      try {
        await sql.unsafe(`insert into items default values`);
        const rows = await sql.unsafe<{ n: number }[]>(`select n from items order by id`);
        expect(rows.map((row) => row.n)).toEqual([7, 8, 2]);
      } finally {
        await sql.end({ timeout: 5 });
      }
    } finally {
      await database.close();
    }
  },
  300_000,
);

for (const [name, statement] of [
  ["set to another value", `alter table items alter column n set default 5`],
  ["dropped", `alter table items alter column n drop default`],
] as const) {
  postgresTest(
    gate,
    `a default of a domain-typed column ${name} by hand is OKM1520 on check`,
    async () => {
      const database = await createIsolatedDatabase();
      const client = openPostgres(database.url);
      try {
        await withLoopProject(database.url, program(".default(1)"), async (project) => {
          expect((await project.run("generate", "init")).status).toBe(0);
          expect((await project.run("migrate", "apply")).status).toBe(0);
          const clean = await project.run("check");
          expect(clean.status, clean.out).toBe(0);
          await client.unsafe(statement);
          const drifted = await project.run("check");
          expect(drifted.status, drifted.out).not.toBe(0);
          expect(drifted.out).toContain("OKM1520");
          expect(drifted.out).toContain("default");
        });
      } finally {
        await client.end({ timeout: 5 });
        await database.close();
      }
    },
    180_000,
  );
}
