/**
 * Distance order, similarity scores, and headline snippets on Postgres.
 *
 * GiST `gist_trgm_ops` returns `<->` order as an index scan. GIN cannot.
 * Headline options are a bound parameter the server's parser reads back.
 * A missing `pg_trgm`, or one installed in another schema, is OKM1811.
 */

import { expect } from "bun:test";

import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import { OkmError } from "../src/contracts/error.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import {
  explain,
  headline,
  id,
  matches,
  schema,
  table,
  text,
  tsvector,
} from "../src/dialects/pg/index.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const trgm = pgTrgm();
const products = table("products", { id: id(), name: text() });
const articles = table("articles", {
  id: id(),
  title: text(),
  body: text(),
  document: tsvector(),
});
const app = schema({
  casing: "snake",
  tables: [products, articles],
  extensions: [trgm],
});

const ROWS = 60_000;

type Plan = readonly string[] | null;

/** Plan lines that sort. A GiST distance order has none. */
function hasSort(plan: Plan): boolean {
  return (plan ?? []).some((line) => /^\s*(?:->\s*)?Sort\b/.test(line));
}

/** An index scan on `index`. */
function indexScan(plan: Plan, index: string): boolean {
  return (plan ?? []).some((line) => line.includes("Index Scan") && line.includes(index));
}

postgresTest(
  gate,
  "distance orders closest first and similarity is the score",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create extension if not exists pg_trgm`);
      await sql.unsafe(
        `create table products (id uuid primary key default gen_random_uuid(), name text not null)`,
      );
      await sql.unsafe(
        `insert into products (name) values ('keybord'), ('keyboard'), ('unrelated words')`,
      );
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: app });
      try {
        const hits = await db.products.find({
          where: { name: trgm.similar("keybord") },
          orderBy: { name: trgm.distance("keybord") },
          select: { name: true, score: trgm.similarity("keybord") },
          limit: 5,
        });
        const oracle = await sql<{ name: string; score: string }[]>`
          select name, similarity(name, 'keybord') as score
          from products
          where name operator(public.%) 'keybord'
          order by name operator(public.<->) 'keybord'
        `;
        expect(hits.map((row) => row.name)).toEqual(oracle.map((row) => row.name));
        expect(hits[0]?.name).toBe("keybord");
        expect(hits[0]?.score).toBe(1);
        for (const row of hits) {
          expect(row.score).toBeGreaterThanOrEqual(0);
          expect(row.score).toBeLessThanOrEqual(1);
        }
        expect(hits.map((row) => row.score)).toEqual(oracle.map((row) => Number(row.score)));
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "GiST orders by distance with an index scan and GIN sorts",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create extension if not exists pg_trgm`);
      await sql.unsafe(
        `create table products (id uuid primary key default gen_random_uuid(), name text not null)`,
      );
      await sql.unsafe(
        `insert into products (name) select 'item ' || md5(i::text) from generate_series(1, ${ROWS}) i`,
      );
      await sql.unsafe(`insert into products (name) values ('keybord')`);
      await sql.unsafe(
        `create index products_name_gist on products using gist (name gist_trgm_ops)`,
      );
      await sql.unsafe(`analyze products`);
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: app });
      try {
        const query = db.products.find({
          orderBy: { name: trgm.distance("keybord") },
          select: ["name"],
          limit: 5,
        });
        const gist = await explain(db.products, query);
        expect(indexScan(gist.plan, "products_name_gist"), (gist.plan ?? []).join("\n")).toBe(true);
        expect(hasSort(gist.plan), (gist.plan ?? []).join("\n")).toBe(false);
        await sql.unsafe(`drop index products_name_gist`);
        await sql.unsafe(
          `create index products_name_gin on products using gin (name gin_trgm_ops)`,
        );
        await sql.unsafe(`analyze products`);
        const gin = await explain(db.products, query);
        expect(hasSort(gin.plan), (gin.plan ?? []).join("\n")).toBe(true);
        expect(indexScan(gin.plan, "products_name_gin"), (gin.plan ?? []).join("\n")).toBe(false);
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "headline options round-trip and the configuration is the matches language",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(`create extension if not exists pg_trgm`);
      await sql.unsafe(`
        create table articles (
          id uuid primary key default gen_random_uuid(),
          title text not null,
          body text not null,
          document tsvector generated always as (to_tsvector('english', body)) stored
        )
      `);
      await sql.unsafe(
        `insert into articles (title, body) values ('Fast', 'A <b>fast</b> orm runs')`,
      );
      const name = await sql<{ name: string }[]>`select current_database() as name`;
      const databaseName = name[0]?.name;
      if (databaseName === undefined) throw new Error("database name missing");
      await sql.unsafe(
        `alter database ${databaseName} set default_text_search_config to 'pg_catalog.simple'`,
      );
      await sql.unsafe(`set default_text_search_config to 'pg_catalog.simple'`);
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: app });
      try {
        const cases = [
          { startSel: "<mark>", stopSel: "</mark>" },
          { startSel: "a,b", stopSel: "c" },
          { startSel: `a',"b`, stopSel: "END" },
        ] as const;
        for (const options of cases) {
          const call = {
            where: { document: matches("fast orm", { language: "english" }) },
            select: {
              snippet: headline("body", matches("fast orm", { language: "english" }), options),
            },
            limit: 1,
          };
          const built = await db.articles.find(call).sql();
          const bound = built.params.find((param) => param?.startsWith("StartSel="));
          if (typeof bound !== "string") throw new Error("headline options were not bound");
          const rows = await db.articles.find(call);
          const oracle = await sql<{ snippet: string }[]>`
            select ts_headline(
              'english'::regconfig,
              body,
              websearch_to_tsquery('english'::regconfig, 'fast orm'),
              ${bound}::text
            ) as snippet
            from articles
          `;
          expect(rows[0]?.snippet).toBe(oracle[0]?.snippet);
          expect(rows[0]?.snippet).toContain(options.startSel);
          expect(rows[0]?.snippet).toContain(options.stopSel);
        }
        const english = await db.articles.find({
          select: { snippet: headline("body", matches("run", { language: "english" })) },
          limit: 1,
        });
        const simple = await db.articles.find({
          select: { snippet: headline("body", matches("run")) },
          limit: 1,
        });
        const englishOracle = await sql<{ snippet: string }[]>`
          select ts_headline(
            'english'::regconfig,
            body,
            websearch_to_tsquery('english'::regconfig, 'run')
          ) as snippet
          from articles
        `;
        const simpleOracle = await sql<{ snippet: string }[]>`
          select ts_headline(
            current_setting('default_text_search_config')::regconfig,
            body,
            websearch_to_tsquery('run')
          ) as snippet
          from articles
        `;
        expect(english[0]?.snippet).toBe(englishOracle[0]?.snippet);
        expect(simple[0]?.snippet).toBe(simpleOracle[0]?.snippet);
        expect(english[0]?.snippet).not.toBe(simple[0]?.snippet);
      } finally {
        await db.close();
        await pool.close();
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);

postgresTest(
  gate,
  "a missing pg_trgm, or one in another schema, is OKM1811",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(
        `create table products (id uuid primary key default gen_random_uuid(), name text not null)`,
      );
      await sql.unsafe(`insert into products (name) values ('keybord')`);
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: app });
      try {
        const missing = await db.products
          .find({ orderBy: { name: trgm.distance("keybord") }, limit: 1 })
          .catch((error: unknown) => error);
        expect(missing).toBeInstanceOf(OkmError);
        if (missing instanceof OkmError) {
          expect(missing.code).toBe("OKM1811");
          expect(missing.message).toBe("Extension pg_trgm is not installed on the server.");
        }
        const missingScore = await db.products
          .find({ select: { name: trgm.similarity("keybord") }, limit: 1 })
          .catch((error: unknown) => error);
        expect(missingScore).toBeInstanceOf(OkmError);
        if (missingScore instanceof OkmError) {
          expect(missingScore.code).toBe("OKM1811");
          expect(missingScore.message).toBe("Extension pg_trgm is not installed on the server.");
        }
      } finally {
        await db.close();
        await pool.close();
      }
      await sql.unsafe(`create schema ext`);
      await sql.unsafe(`create extension pg_trgm schema ext`);
      const again = open({ url: database.url });
      const moved = connect(again, { schema: app });
      try {
        const other = await moved.products
          .find({ orderBy: { name: trgm.distance("keybord") }, limit: 1 })
          .catch((error: unknown) => error);
        expect(other).toBeInstanceOf(OkmError);
        if (other instanceof OkmError) {
          expect(other.code).toBe("OKM1811");
          expect(other.message).toBe("Extension pg_trgm is not installed on the server.");
        }
        const otherScore = await moved.products
          .find({ select: { name: trgm.similarity("keybord") }, limit: 1 })
          .catch((error: unknown) => error);
        expect(otherScore).toBeInstanceOf(OkmError);
        if (otherScore instanceof OkmError) {
          expect(otherScore.message).toBe("Extension pg_trgm is not installed on the server.");
        }
      } finally {
        await moved.close();
        await again.close();
      }
    } finally {
      await sql.end({ timeout: 5 });
      await database.close();
    }
  },
  60_000,
);
