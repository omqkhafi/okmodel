/**
 * Search on Postgres: rank, an explicit order, count, include, tenancy, page,
 * `any-word`, and the generic plan of a prepared read.
 */

import { expect } from "bun:test";

import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  t,
  many,
  matches,
  relevance,
  schema,
  sql as fragment,
  table,
} from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";

const TENANT_A = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";
const TENANT_B = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8e";
const HIGH = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c02";
const LOW = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c01";
const MISS = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c03";
const HIDDEN = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c04";
const COMMENT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c05";
const NOTE = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c06";

const pages = table(
  "pages",
  {
    id: t.id({ supplied: true }),
    title: t.text(),
    body: t.tsvector(),
  },
  {
    relations: { comments: many("comments", "noteId") },
    presets: {
      titled: (q, title: string) => q.where({ title }),
    },
  },
);

const comments = table("comments", {
  id: t.id({ supplied: true }),
  noteId: t.uuid().references("pages"),
  body: t.text(),
});

const notes = table("notes", {
  id: t.id({ supplied: true }),
  body: t.tsvector(),
  titleDoc: t.tsvector(),
});

const app = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [pages, comments, notes],
});

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "search ranks matches, keeps the tenant, and refuses a page",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(app.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connect(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
      try {
        await db.connected;
        const a = db.for({ tenantId: TENANT_A });
        const b = db.for({ tenantId: TENANT_B });
        await a.pages.insert([
          { id: LOW, title: "a", body: "'deploy':1" },
          { id: HIGH, title: "b", body: "'deploy':1,2,3" },
          { id: MISS, title: "c", body: "'other':1" },
        ]);
        await b.pages.insert({ id: HIDDEN, title: "z", body: "'deploy':1,2,3,4" });
        await a.comments.insert({ id: COMMENT, noteId: HIGH, body: "seen" });
        await a.notes.insert({ id: NOTE, body: "'deploy':1", titleDoc: "'other':1" });

        const ranked = await a.pages.find({
          search: "deploy",
          include: { comments: { limit: 5 } },
          limit: 5,
        });
        expect(ranked.map((row) => row.id)).toEqual([HIGH, LOW]);
        expect(ranked[0]?.comments.map((comment) => comment.body)).toEqual(["seen"]);
        expect(ranked[1]?.comments).toEqual([]);

        const byTitle = await a.pages.find({
          search: "deploy",
          orderBy: { title: "asc" },
          limit: 5,
        });
        expect(byTitle.map((row) => row.id)).toEqual([LOW, HIGH]);

        expect(await a.pages.count({ search: "deploy" })).toBe(2);
        expect(await b.pages.count({ search: "deploy" })).toBe(1);
        const owned = await a.pages.find({
          search: "deploy",
          where: { title: "b" },
          limit: 5,
        });
        expect(owned.map((row) => row.id)).toEqual([HIGH]);
        const preset = await a.pages.titled("a").find({ search: "deploy", limit: 5 });
        expect(preset.map((row) => row.id)).toEqual([LOW]);

        const described = await a.pages.find({ search: "deploy", limit: 5 }).sql();
        const manual = await a.pages
          .find({
            where: { body: matches("deploy") },
            orderBy: { body: relevance("deploy"), id: "asc", tenantId: "asc" },
            limit: 5,
          })
          .sql();
        expect(described.text).toBe(manual.text);
        expect(described.params).toEqual(manual.params);
        expect(described.text).toContain(`"tenant_id" = `);
        expect(described.params[0]).toBe(TENANT_A);
        expect(described.text.includes(TENANT_A)).toBe(false);

        let multi: unknown;
        try {
          await a.notes.find({ search: "deploy", limit: 5 });
        } catch (error) {
          multi = error;
        }
        expect(multi).toBeInstanceOf(OkmError);
        if (multi instanceof OkmError) {
          expect(multi.message).toContain("body");
          expect(multi.message).toContain("titleDoc");
        }
        const oneColumn = await a.notes.find({
          search: { for: "deploy", in: "body" },
          limit: 5,
        });
        expect(oneColumn.map((row) => row.id)).toEqual([NOTE]);

        let page: unknown;
        try {
          await a.pages.page({ search: "deploy", limit: 1 } as { limit: number });
        } catch (error) {
          page = error;
        }
        expect(page).toBeInstanceOf(OkmError);
        if (page instanceof OkmError) {
          expect(page.code).toBe("OKM1120");
          expect(page.message).toContain("page() does not accept the option `search`");
        }
      } finally {
        await db.close();
      }
    });
  },
  20_000,
);

const posts = table("posts", {
  id: t.id({ supplied: true }),
  title: t.text(),
  doc: t.tsvector().generated((c) => fragment`to_tsvector('arabic', ${c.title!})`),
});
const blog = schema({ casing: "snake", tables: [posts] });

/** A primary key that sorts by `n`. */
function postId(n: number): string {
  return `01890c5a-8f0e-7c3a-9b2d-${n.toString(16).padStart(12, "0")}`;
}

postgresTest(
  gate,
  "any-word ranks two words above one, then by primary key, and no text raises",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(blog.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      const db = connect(primaryUrl(), { schema: blog, searchPath: schemaName, max: 1 });
      try {
        await db.connected;
        // Inserted out of key order, so a tie cannot pass by insertion order.
        await db.posts.insert([
          { id: postId(3), title: "pilot" },
          { id: postId(5), title: "طقس اليوم" },
          { id: postId(2), title: "رخصة" },
          { id: postId(4), title: "رخصة pilot" },
          { id: postId(1), title: "crew deploy rollback" },
        ]);
        const ids = async (search: string): Promise<string[]> => {
          const rows = await db.posts.find({
            search: { for: search, match: "any-word", language: "arabic" },
            limit: 20,
          });
          return rows.map((row) => row.id);
        };

        // Mixed, Arabic, and English.
        expect(await ids("رخصة pilot")).toEqual([postId(4), postId(2), postId(3)]);
        expect(await ids("رخصة missing")).toEqual([postId(2), postId(4)]);
        expect(await ids("pilot missing")).toEqual([postId(3), postId(4)]);
        expect(
          await db.posts.count({
            search: { for: "رخصة pilot", match: "any-word", language: "arabic" },
          }),
        ).toBe(3);

        expect(await ids("crew' | 'pilot")).toEqual([postId(1), postId(3), postId(4)]);
        expect(await ids("deploy,rollback")).toEqual([postId(1)]);
        for (const text of ["o'reilly \\", "foo:* bar:A"]) {
          expect(await ids(text)).toEqual([]);
        }
        for (const language of ["english", undefined]) {
          for (const text of ["the and of", "   "]) {
            const rows = await db.posts.find({
              search: {
                for: text,
                match: "any-word",
                ...(language === undefined ? {} : { language }),
              },
              limit: 20,
            });
            // The database default is english here, so both drop the stop words.
            expect(rows).toEqual([]);
          }
        }
        const empty = await db.posts
          .find({ search: { for: "", match: "any-word" }, limit: 1 })
          .catch((error: unknown) => error);
        expect(empty).toBeInstanceOf(OkmError);
        if (empty instanceof OkmError) expect(empty.code).toBe("OKM1120");
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);

postgresTest(
  gate,
  "a prepared read keeps its rows on the generic plan, with one InitPlan and the GIN index",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      for (const statement of renderCatalog(blog.catalog, schemaName)) {
        await sql.unsafe(statement);
      }
      await sql.unsafe(
        `insert into "${schemaName}".posts (id, title)
         select gen_random_uuid(), case when i % 100 = 0 then 'pilot ' when i % 101 = 0 then 'crew ' else '' end || md5(i::text)
         from generate_series(1, 20000) i`,
      );
      await sql.unsafe(`create index posts_doc_gin on "${schemaName}".posts using gin (doc)`);
      await sql.unsafe(`analyze "${schemaName}".posts`);
      const db = connect(primaryUrl(), { schema: blog, searchPath: schemaName, max: 1 });
      const session = await sql.reserve();
      try {
        await db.connected;
        const read = await db.posts
          .find({
            search: { for: "pilot crew", match: "any-word", language: "arabic" },
            limit: 20,
          })
          .sql();
        await session.unsafe(`set search_path to "${schemaName}"`);
        await session.unsafe(`prepare any_word as ${read.text}`);
        const literals = read.params.map((param) => `'${String(param)}'`).join(", ");
        const runs: string[][] = [];
        for (let run = 0; run < 10; run++) {
          const rows = await session.unsafe(`execute any_word(${literals})`).values();
          runs.push(rows.map((row) => String(row[0])));
        }
        expect(runs[0]).toHaveLength(20);
        for (const rows of runs) expect(rows).toEqual(runs[0] ?? []);
        const counts = await session.unsafe(
          `select generic_plans::int as generic from pg_prepared_statements where name = 'any_word'`,
        );
        expect(Number(counts[0]?.["generic"])).toBeGreaterThan(0);
        const plan = (await session.unsafe(`explain execute any_word(${literals})`).values())
          .map((row) => String(row[0]))
          .join("\n");
        // A generic plan keeps the parameters as `$n`.
        expect(plan).toContain("$1");
        expect(plan.match(/^\s*(?:->\s*)?InitPlan/gm)?.length, plan).toBe(1);
        expect(plan).toContain("Bitmap Index Scan on posts_doc_gin");
      } finally {
        await session.unsafe(`deallocate all`);
        session.release();
        await db.close();
      }
    });
  },
  60_000,
);
