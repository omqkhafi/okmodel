/**
 * A generated `tsvector` is `hidden({ filterable: true })` without being asked.
 *
 * - the default row leaves it out, a `select` returns it, `where` and `orderBy` still take it
 * - `.hidden()` before `.generated()` keeps the column hidden and not filterable
 *
 * Real Postgres.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  id,
  matches,
  relevance,
  schema,
  sql,
  table,
  text,
  tsvector,
} from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();

const posts = table("posts", {
  id: id(),
  title: text(),
  search: tsvector().generated((c) => sql`to_tsvector('simple', ${c.title!})`),
  closed: tsvector()
    .hidden()
    .generated((c) => sql`to_tsvector('simple', ${c.title!})`),
});
const app = schema({ casing: "snake", tables: [posts] });

const QUERY = "okmcanaryquery";

postgresTest(
  gate,
  "a generated tsvector is off the default row, named by select, and a where and orderBy key",
  async () => {
    await withPostgresSchema(async (admin, name) => {
      for (const statement of renderCatalog(app.catalog, name)) await admin.unsafe(statement);
      const db = connect(primaryUrl(), { schema: app, searchPath: name, max: 2 });
      try {
        await db.connected;
        const inserted = await db.posts.insert({ title: `fast ${QUERY} orm` });
        expect(Object.keys(inserted).sort()).toEqual(["id", "title"]);

        const rows = await db.posts.find({ limit: 10 });
        expect(Object.keys(rows[0] ?? {}).sort()).toEqual(["id", "title"]);

        const withIt = await db.posts.find({ select: ["id", "search"], limit: 10 });
        expect(withIt[0]?.search).toBe(`'fast':1 '${QUERY}':2 'orm':3`);
        const one = await db.posts.one({ where: { id: inserted.id }, select: ["closed"] });
        expect(one?.closed).toContain("fast");

        const found = await db.posts.find({
          where: { search: matches(QUERY, { language: "simple" }) },
          limit: 10,
        });
        expect(found.map((row) => row.id)).toEqual([inserted.id]);
        const ranked = await db.posts.find({
          where: { search: matches(QUERY, { language: "simple" }) },
          orderBy: { search: relevance(QUERY, { language: "simple" }) },
          limit: 10,
        });
        expect(ranked).toHaveLength(1);

        // `.hidden()` first: still hidden, and not a where key.
        let refused: unknown;
        try {
          await db.posts.find({
            where: { closed: matches(QUERY, { language: "simple" }) } as never,
            limit: 1,
          });
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeInstanceOf(OkmError);
        expect((refused as OkmError).code).toBe("OKM1120");

        // The plan says why the column is off the row.
        const shown = await db.posts
          .find({ where: { search: matches(QUERY, { language: "simple" }) }, limit: 1 })
          .inspect();
        expect(JSON.stringify(shown)).toContain("hidden posts.search excluded");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
