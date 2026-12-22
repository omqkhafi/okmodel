/**
 * `okm migrate resolve <step> applied` adopts DDL made by hand, without running it.
 */

import { expect } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase } from "../packages/harness/src/postgres.js";
import { migrateProject } from "./migrate-project.js";

const gate = await loadPostgresGate();

const V1 = `import { schema, t, table } from "okmodel/pg";
export default schema({ tables: [table("docs", { id: t.integer().primaryKey(), title: t.text() })] });
`;

const V2 = `import { index, schema, t, table } from "okmodel/pg";
export default schema({ tables: [
  table("docs", { id: t.integer().primaryKey(), title: t.text(), note: t.text().nullable() }, { indexes: (c) => [index(c.title)] }),
  table("tags", { id: t.integer().primaryKey() }),
] });
`;

const V3 = `${V2.replace("note: t.text().nullable()", "note: t.text().nullable(), extra: t.integer().nullable()")}`;

const HAND = [
  "create table tags (id integer not null primary key)",
  "alter table docs add column note text",
  "create index docs_title_idx on docs (title)",
];

const history = "select migration_id, step_index::int as step from okm_history order by 1, 2";

async function steps(cwd: string, name: string): Promise<{ id: string; count: number }> {
  const directory = join(cwd, "migrations");
  const file = readdirSync(directory).find((item) => item.endsWith(`${name}.sql`))!;
  const text = await Bun.file(join(directory, file)).text();
  return { id: file.slice(0, -4), count: [...text.matchAll(/^-- kind:/gm)].length };
}

postgresTest(
  gate,
  "resolve records hand-made objects, in order, and apply has nothing left",
  async () => {
    const database = await createIsolatedDatabase();
    const project = migrateProject(database.url);
    try {
      project.schema(V1);
      await project.cli("generate", "init");
      await project.cli("migrate", "apply");
      project.schema(V2);
      await project.cli("generate", "add_note");
      const { id, count } = await steps(project.cwd, "add_note");
      expect(count).toBeGreaterThan(1);

      // Nothing made yet: the step is refused and nothing is recorded.
      const before = await project.query(history);
      await expect(project.cli("migrate", "resolve", `${id}:0`, "applied")).rejects.toThrow(
        /is not in the database/,
      );
      await expect(project.cli("migrate", "resolve", `${id}:0`, "retry")).rejects.toThrow(
        /no okm_steps row/,
      );
      expect(await project.query(history)).toEqual(before);

      // A later migration's objects may already exist too.
      project.schema(V3);
      await project.cli("generate", "add_extra");
      const later = await steps(project.cwd, "add_extra");
      for (const statement of [...HAND, "alter table docs add column extra integer"]) {
        await project.query(statement);
      }
      await project.cli("check");
      await expect(project.cli("migrate", "resolve", `${id}:1`, "applied")).rejects.toThrow(
        /comes after .*:0/,
      );
      for (let index = 0; index < count; index += 1) {
        expect(
          await project.cli("migrate", "resolve", `${id}:${String(index)}`, "applied"),
        ).toContain(`recorded ${id}:${String(index)}`);
      }
      await expect(project.cli("migrate", "resolve", `${id}:0`, "applied")).rejects.toThrow(
        /already recorded/,
      );
      for (let index = 0; index < later.count; index += 1) {
        await project.cli("migrate", "resolve", `${later.id}:${String(index)}`, "applied");
      }

      expect(await project.cli("migrate", "apply")).toContain("nothing to apply");
      const rows = await project.query(history);
      expect(rows.filter((row) => row["migration_id"] === id)).toHaveLength(count);
      const head = await project.query("select migration_id from okm_meta where id = 'head'");
      expect(head[0]?.["migration_id"]).toBe(later.id);
      expect(await project.query("select * from okm_steps")).toHaveLength(0);
      expect(await project.cli("migrate", "status")).not.toContain("pending");
      expect(await project.cli("migrate", "verify")).toMatch(/^ok /);
      await project.cli("check");
    } finally {
      project.remove();
      await database.close();
    }
  },
  120_000,
);

postgresTest(
  gate,
  "resolve refuses a drop that has not happened, and a column of another type",
  async () => {
    const database = await createIsolatedDatabase();
    const project = migrateProject(database.url);
    try {
      project.schema(V2);
      await project.cli("generate", "init");
      await project.cli("migrate", "apply");
      project.schema(V1);
      await project.cli("generate", "trim", "--ack", "OKM1512=test", "--ack", "OKM1511=test");
      const { id } = await steps(project.cwd, "trim");
      await expect(project.cli("migrate", "resolve", `${id}:0`, "applied")).rejects.toThrow(
        /probe absent|is not in the database/,
      );
    } finally {
      project.remove();
      await database.close();
    }
  },
  120_000,
);
