/**
 * `array({ dims })` is a validation setting, not a database type.
 *
 * PostgreSQL stores `integer[][]` as `integer[]` and does not track the rank.
 * Check, push, generate, migrate verify, and pull ignore the rank.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { closedLoop, withLoopProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

function source(dims: number | undefined, extra = ""): string {
  const column =
    dims === undefined ? "t.integer().array()" : `t.integer().array({ dims: ${dims} })`;
  return `import { schema, table, t } from "okmodel/pg";

const grids = table("grids", { id: t.identity(), cells: ${column}${extra} });

export default schema({ tables: [grids] });
`;
}

postgresTest(
  gate,
  "an array with dims 2 on an empty database closes the loop: check, migrate verify, and pull all agree",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(2), database.url);
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "okm push of an array with dims 2 applies once, and the second push and generate find no changes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      await withLoopProject(database.url, source(2), async (project) => {
        expect((await project.run("push")).status).toBe(0);
        const second = await project.run("push");
        expect(second.status).toBe(0);
        expect(second.out).toContain("no changes");
        expect((await project.run("check")).status).toBe(0);
        expect((await project.run("generate", "init")).status).toBe(0);
        expect((await project.run("generate")).out).toContain("no changes");
        expect((await project.run("migrate", "verify")).status).toBe(0);
      });
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "adding an array column with dims 3 to a table with rows closes the evolution loop",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(undefined), database.url, {
        evolve: {
          next: source(undefined, ", cube: t.integer().array({ dims: 3 }).nullable()"),
          seed: [`insert into grids (cells) values ('{1,2}')`],
        },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
    } finally {
      await database.close();
    }
  },
  240_000,
);

postgresTest(
  gate,
  "changing dims from 1 to 2 on a table with rows plans no SQL, writes a no-SQL migration, and the loop closes",
  async () => {
    const database = await createIsolatedDatabase();
    try {
      const outcome = await closedLoop(source(undefined), database.url, {
        evolve: { next: source(2), seed: [`insert into grids (cells) values ('{1,2}')`] },
      });
      if (outcome.kind !== "passed") throw new Error(JSON.stringify(outcome, null, 2));
      expect(outcome.outputs["evolve generate"]).not.toContain("no changes");
    } finally {
      await database.close();
    }
  },
  240_000,
);
