/**
 * `wordSimilar`, `hasKey`, and `hasAnyKey` use the indexes the handbook names.
 *
 * `wordSimilar(q)` is `column %> q`: q is similar to a word inside the column. It
 * returns the rows `word_similarity(q, column)` selects, and a GIN trigram index
 * serves it. `hasKey` and `hasAnyKey` are the `?` and `?|` operators, so a GIN
 * index on the jsonb column serves them. `explain()` is the plan source, so the
 * proof runs through the same call a user makes. The `?` in the statement text
 * survives every driver's parameter handling.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DRIVERS,
  driverRuns,
  openClient,
  type DriverName,
  type Opened,
} from "../packages/harness/src/client-matrix.js";
import {
  loadPostgresGate,
  postgresTest,
  requirePostgresWhenAsked,
} from "../packages/harness/src/postgres-test.js";
import { createIsolatedDatabase, openPostgres } from "../packages/harness/src/postgres.js";
import { open } from "../src/adapters/pg/postgresjs.js";
import {
  explain,
  hasAnyKey,
  hasKey,
  id,
  jsonb,
  schema,
  table,
  text,
} from "../src/dialects/pg/index.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const gate = await loadPostgresGate();
requirePostgresWhenAsked(gate);

const trigram = pgTrgm();
const notes = table("notes", { id: id(), title: text() });
const docs = table("docs", { id: id(), meta: jsonb<Record<string, unknown>>() });
const app = schema({ casing: "snake", tables: [notes, docs], extensions: [trigram] });

const TRIGRAM_ROWS = 60_000;
const JSON_ROWS = 120_000;

/** Reports whether the server ships the extension, as the extension tests do. */
async function available(sql: ReturnType<typeof openPostgres>, name: string): Promise<boolean> {
  const rows = await sql<
    { name: string }[]
  >`select name from pg_available_extensions where name = ${name}`;
  return rows.length > 0;
}

const byText = (a: string, b: string): number => a.localeCompare(b);

/** The ids of rows, in one order, so two result sets compare as sets. */
function ids(rows: readonly { readonly id: string }[]): string[] {
  return rows.map((row) => row.id).sort(byText);
}

/** Plan lines that name an index scan, so a failure prints the plan. */
function indexScan(plan: readonly string[] | null, index: string): boolean {
  return (plan ?? []).some((line) => line.includes(`Bitmap Index Scan on ${index}`));
}

postgresTest(
  gate,
  "wordSimilar returns the word_similarity rows and a GIN trigram index serves it",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      if (!(await available(sql, "pg_trgm"))) return;
      await sql.unsafe(`create extension if not exists pg_trgm`);
      await sql.unsafe(
        `create table notes (id uuid primary key default gen_random_uuid(), title text not null)`,
      );
      await sql.unsafe(
        `insert into notes (title)
         select 'note ' || md5(i::text) || ' ' || md5((i * 7)::text) || ' launch' || (i % 9)
         from generate_series(1, ${TRIGRAM_ROWS}) i`,
      );
      await sql.unsafe(
        `insert into notes (title) select 'weekly launchpad review ' || i from generate_series(1, 50) i`,
      );
      await sql.unsafe(`create index notes_title_trgm on notes using gin (title gin_trgm_ops)`);
      await sql.unsafe(`analyze notes`);
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: app });
      try {
        const query = "lunchpad";
        const where = { title: trigram.wordSimilar(query) };
        const built = await db.notes.find({ where, limit: 1 }).sql();
        expect(built.text).toContain(`t."title" operator("public".%>) $1`);
        const oracle = await sql<{ id: string }[]>`
          select id from notes
          where word_similarity(${query}, title)
            >= current_setting('pg_trgm.word_similarity_threshold')::real
        `;
        expect(oracle.length).toBe(50);
        const found = await db.notes.find({ where, select: ["id"], limit: 100_000 });
        expect(ids(found)).toEqual(ids(oracle));
        const plan = await explain(db.notes, db.notes.find({ where, limit: 100_000 }));
        expect(indexScan(plan.plan, "notes_title_trgm"), (plan.plan ?? []).join("\n")).toBe(true);
        // `similar` keeps its direction: the whole value against the query.
        const similar = await db.notes
          .find({ where: { title: trigram.similar(query) }, limit: 1 })
          .sql();
        expect(similar.text).toContain(`t."title" operator("public".%) $1`);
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
  "hasKey and hasAnyKey return the same rows as jsonb_exists and a GIN index serves them",
  async () => {
    const database = await createIsolatedDatabase();
    const sql = openPostgres(database.url);
    try {
      await sql.unsafe(
        `create table docs (id uuid primary key default gen_random_uuid(), meta jsonb not null)`,
      );
      await sql.unsafe(
        `insert into docs (meta)
         select jsonb_build_object('n', i, 'common', true)
           || case when i % 3000 = 0 then jsonb_build_object('rare', true) else '{}'::jsonb end
           || case when i % 4000 = 0 then jsonb_build_object('scarce', 1) else '{}'::jsonb end
         from generate_series(1, ${JSON_ROWS}) i`,
      );
      await sql.unsafe(`create index docs_meta_gin on docs using gin (meta)`);
      await sql.unsafe(`analyze docs`);
      const pool = open({ url: database.url });
      const db = connect(pool, { schema: app });
      try {
        const one = await db.docs.find({
          where: { meta: hasKey("rare") },
          select: ["id"],
          limit: 100_000,
        });
        const expectedOne = await sql<
          { id: string }[]
        >`select id from docs where jsonb_exists(meta, 'rare')`;
        expect(expectedOne.length).toBe(JSON_ROWS / 3000);
        expect(ids(one)).toEqual(ids(expectedOne));

        const keys = ["rare", "scarce", "missing"];
        const any = await db.docs.find({
          where: { meta: hasAnyKey(keys) },
          select: ["id"],
          limit: 100_000,
        });
        const expectedAny = await sql<{ id: string }[]>`
          select id from docs where jsonb_exists_any(meta, ${keys}::text[])
        `;
        expect(ids(any)).toEqual(ids(expectedAny));
        expect(any.length).toBeGreaterThan(one.length);

        for (const where of [{ meta: hasKey("rare") }, { meta: hasAnyKey(keys) }]) {
          const plan = await explain(db.docs, db.docs.find({ where, limit: 100_000 }));
          expect(indexScan(plan.plan, "docs_meta_gin"), (plan.plan ?? []).join("\n")).toBe(true);
        }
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

/** Keys with the characters a driver might read as a placeholder. */
const KEYS = ["plain", "what?", "?", "a|b", "?|", "?&", "$1", "it's", 'say "hi"', "back\\slash"];

const keyed = table("keyed", { id: id(), meta: jsonb<Record<string, unknown>>() });
const keyedApp = schema({ casing: "snake", tables: [keyed] });

for (const driver of DRIVERS) {
  describe(`${driver} jsonb key operators`, () => {
    const skip = !driverRuns(driver) || (driver !== "PGlite" && !gate.run);
    let opened: Opened<typeof keyedApp> | undefined;
    const client = (): Opened<typeof keyedApp>["db"] => {
      if (opened === undefined) throw new Error("client is not open");
      return opened.db;
    };

    beforeAll(async () => {
      if (skip) return;
      opened = await openClient(driver as DriverName, keyedApp);
      await opened.db.keyed.insert([
        ...KEYS.map((key) => ({ meta: { [key]: true } })),
        { meta: { other: 1 } },
      ]);
    }, 60_000);
    afterAll(async () => {
      await opened?.close();
    });

    const run = skip ? test.skip : test;

    run(
      "hasKey sends ? as the operator and finds each key, whatever characters it holds",
      async () => {
        for (const key of KEYS) {
          const query = client().keyed.find({ where: { meta: hasKey(key) }, limit: 10 });
          expect((await query.sql()).text).toContain(`t."meta" operator(pg_catalog.?) $1`);
          const rows = await query;
          expect(rows.map((row) => Object.keys(row.meta))).toEqual([[key]]);
        }
      },
    );

    run("hasAnyKey sends ?| and takes the keys as one array", async () => {
      const query = client().keyed.find({
        where: { meta: hasAnyKey(["what?", "a|b", "absent"]) },
        limit: 10,
      });
      expect((await query.sql()).text).toContain(`t."meta" operator(pg_catalog.?|) $1::text[]`);
      const rows = await query;
      expect(rows.map((row) => Object.keys(row.meta)[0] ?? "").sort(byText)).toEqual([
        "a|b",
        "what?",
      ]);
      expect(
        await client().keyed.find({ where: { meta: hasAnyKey(["absent"]) }, limit: 10 }),
      ).toEqual([]);
    });

    run("explain sends the same statement", async () => {
      const result = await explain(
        client().keyed,
        client().keyed.find({ where: { meta: hasKey("what?") }, limit: 1 }),
      );
      expect(result.plan?.length ?? 0).toBeGreaterThan(0);
    });
  });
}
