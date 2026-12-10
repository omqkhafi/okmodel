/**
 * `returning` on a real Postgres, and a named watch on a postgres.js pool of one.
 *
 * PGlite covers the same returning forms in honest-calls.test.ts. This file is
 * the topology: postgres.js, the primary, one schema.
 */

import { expect } from "bun:test";

import { schema, table, t } from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { watch } from "../src/runtime/pg/watch.js";

const notes = table(
  "notes",
  { id: t.text().primaryKey(), title: t.text() },
  { watch: watch({ feed: { keep: "1d" } }) },
);

const app = schema({ tables: [notes] });

const gate = await loadPostgresGate();

postgresTest(gate, "returning true, false, and a field list on postgres.js", async () => {
  await withPostgresSchema(async (sql, schemaName) => {
    await sql.unsafe("create table notes (id text primary key, title text not null)");
    const db = connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 2 });
    try {
      await db.connected;
      expect(await db.notes.insert({ id: "a", title: "one" }, { returning: true })).toEqual({
        id: "a",
        title: "one",
      });
      expect(await db.notes.insert({ id: "b", title: "two" }, { returning: false })).toEqual({
        count: 1,
      });
      expect(
        await db.notes.update(
          { where: { id: "a" }, set: { title: "renamed" } },
          { returning: false },
        ),
      ).toEqual({ count: 1 });
      expect(
        await db.notes.update(
          { where: { id: "b" }, set: { title: "also" } },
          { returning: ["title"] },
        ),
      ).toEqual([{ title: "also" }]);
      expect(await db.notes.delete({ where: { id: "a" } }, { returning: true })).toEqual([
        { id: "a", title: "renamed" },
      ]);
      expect(await db.notes.delete({ where: { id: "b" } }, { returning: false })).toEqual({
        count: 1,
      });
    } finally {
      await db.close();
    }
  });
});

postgresTest(gate, "postgres.js max 1 refuses a named watch", async () => {
  await withPostgresSchema(async (sql, schemaName) => {
    await sql.unsafe("create table notes (id text primary key, title text not null)");
    const db = connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
    try {
      await db.connected;
      const sub = db.notes.watch("audit", () => undefined);
      const outcome = await Promise.race([
        sub.run().then(
          () => "ran",
          (error: unknown) => error,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 3_000)),
      ]);
      expect(outcome).toMatchObject({ code: "OKM1120" });
      if (outcome instanceof Error) expect(outcome.message).toContain("1");
      await sub.stop();
    } finally {
      await db.close();
    }
  });
});
