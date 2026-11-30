/**
 * `serial`, `smallserial`, and `bigserial` columns are pulled as `sequence()` columns.
 *
 * There is no identity builder for them. Each type is its own test, as a column that is not a key and as
 * the primary key. A database made with SQL is pulled, checked, and baselined on the pulled project.
 */

import { expect } from "bun:test";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { withPulledProject } from "./closed-loop.js";

const gate = await loadPostgresGate();

const KINDS = [
  { type: "serial", pulled: "t.integer()" },
  { type: "smallserial", pulled: "t.smallint()" },
  { type: "bigserial", pulled: "t.bigint()" },
] as const;

/** What a pull of the seeded database wrote and printed. */
type Pulled = { readonly file: string; readonly out: string };

/** Pulls the seeded database, checks the pulled project, and baselines it. */
async function pulled(ddl: string): Promise<Pulled> {
  const database = await createIsolatedDatabase();
  const client = openPostgres(database.url);
  try {
    await client.unsafe(ddl);
    return await withPulledProject(database.url, async (project) => {
      expect(project.pull.status, project.pull.out).toBe(0);
      const check = await project.run(["check"]);
      expect(check.status, check.out).toBe(0);
      const init = await project.run(["generate", "init"]);
      expect(init.status, init.out).toBe(0);
      const baseline = await project.run(["migrate", "baseline"]);
      expect(baseline.status, baseline.out).toBe(0);
      const after = await project.run(["check"]);
      expect(after.status, after.out).toBe(0);
      expect(after.out).not.toContain("comparison skipped");
      return { file: project.pull.files["tables/items.ts"] ?? "", out: project.pull.out };
    });
  } finally {
    await client.end({ timeout: 5 });
    await database.close();
  }
}

for (const kind of KINDS) {
  postgresTest(
    gate,
    `${kind.type} that is not a key is pulled as a sequence column and baselines clean`,
    async () => {
      const { file, out } = await pulled(
        `create table items (id integer primary key, n ${kind.type} not null, label text)`,
      );
      expect(file).toContain(`n: sequence("items_n_seq"`);
      expect(file).toContain(`.column()`);
      expect(out).toContain("written as a sequence() column of the same width, not as an identity");
      expect(out).toContain(`items.n: ${kind.type}`);
    },
    180_000,
  );

  postgresTest(
    gate,
    `${kind.type} as the primary key is pulled as a sequence column and baselines clean`,
    async () => {
      const { file, out } = await pulled(
        `create table items (id ${kind.type} primary key, label text)`,
      );
      expect(file).toContain(`id: sequence("items_id_seq"`);
      expect(file).toContain(`primaryKey: ["id"]`);
      expect(out).toContain(`items.id: ${kind.type}`);
    },
    180_000,
  );
}
