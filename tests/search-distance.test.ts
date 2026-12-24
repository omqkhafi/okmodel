/**
 * Distance, similarity, and headline compile next to `matches` and `relevance`.
 *
 * Both rank functions read the query in a scalar subquery. `any-word` is the
 * same query in `where`, the rank, and `headline`.
 */

import { expect, test } from "bun:test";

import { DriverError } from "../src/adapters/error.js";
import { OkmError } from "../src/contracts/error.js";
import { mapPostgresError } from "../src/dialects/pg/errors.js";
import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { t, headline, matches, relevance, schema, table } from "../src/dialects/pg/index.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";

const trgm = pgTrgm();
const products = table("products", {
  id: t.id({ supplied: true }),
  name: t.text(),
});
const articles = table("articles", {
  id: t.id({ supplied: true }),
  title: t.text(),
  body: t.text(),
  document: t.tsvector(),
});
const app = schema({ casing: "snake", tables: [products, articles], extensions: [trgm] });

type SqlText = { readonly text: string; readonly params: readonly (string | null)[] };

function stub() {
  return {
    capabilities: {
      transactions: "interactive" as const,
      stream: false,
      listen: false,
      cancel: false,
    },
    execute: () =>
      Promise.resolve({ rows: [["170000", "PostgreSQL 17", null]], count: 1, notices: [] }),
    batch: () => Promise.resolve([]),
    stats: () => ({ size: 1, idle: 1, inflight: 0, waiting: 0 }),
    close: () => Promise.resolve(),
  };
}

async function sql(query: { sql(): SqlText | Promise<SqlText> }): Promise<SqlText> {
  return query.sql();
}

/** The code and message of a failure. `.sql()` may throw before it returns a promise. */
async function thrown(query: { sql(): unknown }): Promise<string> {
  try {
    await query.sql();
  } catch (error) {
    return error instanceof OkmError ? `${error.code} ${error.message}` : "other";
  }
  return "none";
}

test("the usage lines compile to distance, similarity, and headline", async () => {
  const db = await connectPglite(stub(), { schema: app });
  const hits = await sql(
    db.products.find({
      where: { name: trgm.similar("keybord") },
      orderBy: { name: trgm.distance("keybord") },
      select: { name: true, score: trgm.similarity("keybord") },
      limit: 5,
    }),
  );
  expect(hits.text).toContain(`t."name" operator("public".%) $2`);
  expect(hits.text).toContain(`similarity(t."name", $1) as "score"`);
  expect(hits.text).toContain(`order by t."name" operator("public".<->) $3 asc`);
  expect(hits.text.includes("nulls")).toBe(false);
  expect(hits.params).toEqual(["keybord", "keybord", "keybord", "5"]);

  const rows = await sql(
    db.articles.find({
      where: { document: matches("fast orm") },
      select: { title: true, snippet: headline("body", matches("fast orm")) },
      limit: 5,
    }),
  );
  expect(rows.text).toContain(
    `ts_headline(current_setting('default_text_search_config')::regconfig, t."body", websearch_to_tsquery($1)) as "snippet"`,
  );
  expect(rows.text).toContain(`t."document" @@ websearch_to_tsquery($2)`);
  expect(rows.params).toEqual(["fast orm", "fast orm", "5"]);
  expect(
    await thrown(
      db.articles.find({
        select: { snippet: headline("document", matches("fast orm")) },
        limit: 1,
      }),
    ),
  ).toBe("OKM1124 headline on document needs a text column.");
});

test("headline uses the matches language and binds the options string", async () => {
  const db = await connectPglite(stub(), { schema: app });
  const marked = await sql(
    db.articles.find({
      where: { document: matches("fast orm", { language: "english" }) },
      select: {
        snippet: headline("body", matches("fast orm", { language: "english" }), {
          startSel: "<mark>",
          stopSel: "</mark>",
          maxWords: 20,
        }),
      },
      limit: 1,
    }),
  );
  expect(marked.text).toContain(
    `ts_headline($1::regconfig, t."body", websearch_to_tsquery($2::regconfig, $3), $4) as "snippet"`,
  );
  expect(marked.text).toContain(`websearch_to_tsquery($5::regconfig, $6)`);
  expect(marked.params[0]).toBe("english");
  expect(marked.params[1]).toBe("english");
  expect(marked.params[3]).toBe("StartSel='<mark>', StopSel='</mark>', MaxWords=20");

  const comma = await sql(
    db.articles.find({
      select: { snippet: headline("body", matches("fast"), { startSel: "a,b" }) },
      limit: 1,
    }),
  );
  expect(comma.params[1]).toBe("StartSel='a,b'");

  const quoted = await sql(
    db.articles.find({
      select: { snippet: headline("body", matches("fast"), { startSel: `a',"b` }) },
      limit: 1,
    }),
  );
  expect(quoted.params[1]).toBe(`StartSel='a'',"b'`);

  const slashed = await sql(
    db.articles.find({
      select: { snippet: headline("body", matches("fast"), { startSel: "a\\b" }) },
      limit: 1,
    }),
  );
  expect(slashed.params[1]).toBe(`StartSel='a\\\\b'`);
});

test("relevance without rank stays ts_rank, and cover is ts_rank_cd", async () => {
  const db = await connectPglite(stub(), { schema: app });
  const plain = await sql(
    db.articles.find({
      orderBy: { document: relevance("fast orm"), id: "asc" },
      limit: 1,
    }),
  );
  expect(plain.text).toContain(
    `order by ts_rank(t."document", (select websearch_to_tsquery($1))) desc`,
  );
  expect(plain.text.includes("ts_rank_cd")).toBe(false);

  const cover = await sql(
    db.articles.find({
      orderBy: { document: relevance("fast orm", { rank: "cover", language: "english" }) },
      limit: 1,
    }),
  );
  expect(cover.text).toContain(
    `order by ts_rank_cd(t."document", (select websearch_to_tsquery($1::regconfig, $2))) desc`,
  );
  expect(cover.params).toEqual(["english", "fast orm", "1"]);
});

test("headline rejects a closed option that the server would reject", () => {
  expect(() => headline("body", matches("fast"), { maxWords: 10 })).toThrow(OkmError);
  expect(() => headline("body", matches("fast"), { maxWords: 1.5 })).toThrow(OkmError);
  expect(() => headline("body", matches("fast"), { minWords: 0 })).toThrow(OkmError);
  expect(() => headline("body", matches("fast"), { maxFragments: -1 })).toThrow(OkmError);
  expect(() => headline("body", matches("fast"), { maxWords: 10, minWords: 10 })).toThrow(OkmError);
  expect(() => headline("Body Name", matches("fast"))).toThrow(OkmError);
  expect(() => headline("body", "fast")).toThrow(OkmError);
  expect(() =>
    headline("body", matches("fast"), { startSel: "<b>", extra: true } as never),
  ).toThrow(OkmError);
  expect(() => relevance("fast", { rank: "density" as "cover" })).toThrow(OkmError);
});

test("a score alias needs one trigram column, and distance is not a filter", async () => {
  const db = await connectPglite(stub(), { schema: app });
  const labeled = table("labeled", {
    id: t.id({ supplied: true }),
    name: t.text(),
    title: t.text(),
  });
  const wide = schema({ tables: [labeled], extensions: [trgm] });
  const other = await connectPglite(stub(), { schema: wide });
  expect(
    await thrown(
      other.labeled.find({
        where: { name: trgm.similar("keybord"), title: trgm.similar("keybord") },
        select: { score: trgm.similarity("keybord") },
        limit: 1,
      }),
    ),
  ).toContain("OKM1121");
  expect(
    await thrown(
      db.products.find({ where: { name: trgm.distance("keybord") as never }, limit: 1 }),
    ),
  ).toContain("belongs in orderBy or select");
  const qualified = pgTrgm({ namespace: "ext" });
  const moved = await sql(
    db.products.find({ orderBy: { name: qualified.distance("keybord") }, limit: 1 }),
  );
  expect(moved.text).toContain(`operator("ext".<->)`);
});

test("a missing text distance or similarity is the extension error", () => {
  const distance = mapPostgresError(
    new DriverError("operator does not exist: text public.<-> text", { sqlstate: "42883" }),
  );
  expect(distance.code).toBe("OKM1811");
  expect(distance.message).toBe("Extension pg_trgm is not installed on the server.");
  const fn = mapPostgresError(
    new DriverError("function similarity(text, unknown) does not exist", { sqlstate: "42883" }),
  );
  expect(fn.code).toBe("OKM1811");
  expect(fn.message).toBe("Extension pg_trgm is not installed on the server.");
  const vector = mapPostgresError(
    new DriverError("operator does not exist: vector public.<-> vector", { sqlstate: "42883" }),
  );
  expect(vector.code).not.toBe("OKM1811");
  const percent = mapPostgresError(
    new DriverError("operator does not exist: text public.% text", { sqlstate: "42883" }),
  );
  expect(percent.code).not.toBe("OKM1811");
  const integer = mapPostgresError(
    new DriverError("function similarity(integer, unknown) does not exist", { sqlstate: "42883" }),
  );
  expect(integer.code).not.toBe("OKM1811");
});

test("headline reads the any-word query with and without a language", async () => {
  const db = await connectPglite(stub(), { schema: app });
  const plain = await sql(
    db.articles.find({
      select: { snippet: headline("body", matches("fast orm", { match: "any-word" })) },
      limit: 1,
    }),
  );
  expect(plain.text).toContain(
    `ts_headline(current_setting('default_text_search_config')::regconfig, t."body", replace(plainto_tsquery($1)::text, ' & ', ' | ')::tsquery) as "snippet"`,
  );
  expect(plain.params).toEqual(["fast orm", "1"]);

  const english = await sql(
    db.articles.find({
      select: {
        snippet: headline("body", matches("fast orm", { match: "any-word", language: "english" })),
      },
      limit: 1,
    }),
  );
  expect(english.text).toContain(
    `ts_headline($1::regconfig, t."body", replace(plainto_tsquery($2::regconfig, $3)::text, ' & ', ' | ')::tsquery) as "snippet"`,
  );
  expect(english.params).toEqual(["english", "english", "fast orm", "1"]);
});
