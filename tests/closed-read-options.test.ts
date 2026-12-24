/**
 * Every read option object refuses a key or a value it does not take.
 *
 * One table of forms. Each row writes one call past the types, the way a JavaScript caller does,
 * and names the code, a part of the message, and a part of the fix. The unknown-key rows share
 * one sentence: `<call> does not accept the option \`key\`.` with `Accepted options: ...` in the
 * fix. A value row is `<call> does not accept <value> for the option \`name\`.` The calls that
 * need a database run on PGlite always, and on the local Postgres when the topology is up.
 */

import { expect, test } from "bun:test";

import { open as openPglite } from "../src/adapters/pg/pglite.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import {
  bucket,
  denseRank,
  headline,
  many,
  matches,
  one,
  rank,
  relevance,
  rowNumber,
  runningTotal,
  schema,
  t,
  table,
} from "../src/dialects/pg/index.js";
import { loadPostgresGate, postgresTest } from "../packages/harness/src/postgres-test.js";
import { withPostgresSchema } from "../packages/harness/src/postgres.js";
import { primaryUrl } from "../packages/harness/src/topology.js";
import { connect as connectPglite } from "../src/runtime/pg/pglite.js";
import { connect as connectPostgres } from "../src/runtime/pg/postgresjs.js";
import { sortable } from "../src/runtime/traits/index.js";

const users = table(
  "users",
  {
    id: t.id({ supplied: true }),
    name: t.text(),
    age: t.integer(),
    seenAt: t.timestamptz(),
    secret: t.text().hidden(),
  },
  { relations: { posts: many("posts", "userId") } },
);
const posts = table(
  "posts",
  { id: t.id({ supplied: true }), userId: t.uuid().references("users"), title: t.text() },
  { relations: { author: one("users", "userId") } },
);
const docs = table("docs", { id: t.id({ supplied: true }), body: t.text(), tsv: t.tsvector() });
const nodes = table(
  "nodes",
  {
    id: t.id({ supplied: true }),
    parentId: t.uuid().nullable().references("nodes"),
    name: t.text(),
  },
  { relations: { parent: one("nodes", "parentId"), children: many("nodes", "parentId") } },
);
const tasks = table(
  "tasks",
  { id: t.text().primaryKey(), title: t.text(), laneId: t.text() },
  { traits: [sortable("laneId")] },
);

const app = schema({ casing: "snake", tables: [users, posts, docs, nodes, tasks] });

/** What a table handle takes, as far as these forms go. */
type Table = {
  find(options?: unknown): unknown;
  one(options: unknown): unknown;
  count(options: unknown): unknown;
  exists(options: unknown): unknown;
  page(options: unknown): unknown;
  aggregate(options: unknown): unknown;
  move(id: string, place: unknown): unknown;
  ancestors(id: string, options?: unknown): unknown;
  descendants(id: string, options?: unknown): unknown;
};
type Handles = Record<string, Table>;
type Row = readonly [label: string, run: () => unknown, code: string, message: string, fix: string];

const any = (value: unknown): never => value as never;
const ROOT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9c8d";

/** What `run` threw, or what its promise rejected with. */
async function failure(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Runs every row: the code, a part of the message, and a part of the fix. */
async function prove(rows: readonly Row[]): Promise<void> {
  const wrong: string[] = [];
  for (const [label, run, code, message, fix] of rows) {
    const error = await failure(run);
    if (!(error instanceof OkmError)) {
      wrong.push(`${label}: not refused (${String(error)})`);
    } else if (error.code !== code) {
      wrong.push(`${label}: code ${error.code}, wanted ${code}: ${error.message}`);
    } else if (!error.message.includes(message)) {
      wrong.push(
        `${label}: message ${JSON.stringify(error.message)} lacks ${JSON.stringify(message)}`,
      );
    } else if (!error.fix.summary.includes(fix)) {
      wrong.push(`${label}: fix ${JSON.stringify(error.fix.summary)} lacks ${JSON.stringify(fix)}`);
    }
  }
  expect(wrong).toEqual([]);
}

const KEY = "does not accept the option";
const NAMES = "Accepted options:";

/** The forms that need no database: a helper refuses its own options when it is called. */
const helpers: readonly Row[] = [
  [
    "bucket key",
    () => bucket("seenAt", "day", any({ as: "d", zzz: 1 })),
    "OKM1120",
    "bucket() " + KEY + " `zzz`.",
    NAMES + " timeZone, as, weekStart.",
  ],
  [
    "bucket renamed",
    () => bucket("seenAt", "day", any({ as: "d", tz: "UTC" })),
    "OKM1120",
    KEY + " `tz`. Did you mean `timeZone`?",
    "Use `timeZone`.",
  ],
  [
    "rowNumber key",
    () => rowNumber(any({ orderBy: { id: "asc" }, as: "n", zzz: 1 })),
    "OKM1120",
    "rowNumber() " + KEY + " `zzz`.",
    NAMES + " partitionBy, orderBy, as.",
  ],
  [
    "rank key",
    () => rank(any({ orderBy: { id: "asc" }, as: "n", zzz: 1 })),
    "OKM1120",
    "rank() " + KEY + " `zzz`.",
    NAMES + " partitionBy, orderBy, as.",
  ],
  [
    "denseRank key",
    () => denseRank(any({ orderBy: { id: "asc" }, as: "n", zzz: 1 })),
    "OKM1120",
    "denseRank() " + KEY + " `zzz`.",
    NAMES,
  ],
  [
    "runningTotal key",
    () => runningTotal("age", any({ orderBy: { id: "asc" }, as: "n", zzz: 1 })),
    "OKM1120",
    "runningTotal() " + KEY + " `zzz`.",
    NAMES,
  ],
  [
    "runningTotal near miss",
    () => runningTotal("age", any({ orderBy: { id: "asc" }, as: "n", partitionby: ["a"] })),
    "OKM1120",
    KEY + " `partitionby`.",
    "Did you mean `partitionBy`?",
  ],
  [
    "matches key",
    () => matches("a", any({ zzz: 1 })),
    "OKM1120",
    "matches() " + KEY + " `zzz`.",
    NAMES + " match, language.",
  ],
  [
    "matches match",
    () => matches("a", any({ match: "zz" })),
    "OKM1120",
    'matches() does not accept `"zz"` for the option `match`.',
    '"natural", "any-word", "all-words", "phrase", or "advanced"',
  ],
  [
    "matches language",
    () => matches("a", any({ language: 5 })),
    "OKM1120",
    "matches() does not accept `5` for the option `language`.",
    'language: "english"',
  ],
  [
    "relevance key",
    () => relevance("a", any({ zzz: 1 })),
    "OKM1120",
    "relevance() " + KEY + " `zzz`.",
    NAMES + " match, language, rank.",
  ],
  [
    "relevance rank",
    () => relevance("a", any({ rank: "x" })),
    "OKM1120",
    'relevance() does not accept `"x"` for the option `rank`.',
    'rank: "cover"',
  ],
  [
    "relevance match",
    () => relevance("a", any({ match: true })),
    "OKM1120",
    "relevance() does not accept `true` for the option `match`.",
    "natural",
  ],
  [
    "headline key",
    () => headline("body", matches("a"), any({ zzz: 1 })),
    "OKM1120",
    "headline() " + KEY + " `zzz`.",
    NAMES + " startSel, stopSel, maxWords, minWords, maxFragments.",
  ],
  [
    "headline near miss",
    () => headline("body", matches("a"), any({ maxword: 5 })),
    "OKM1120",
    KEY + " `maxword`.",
    "Did you mean `maxWords`?",
  ],
  [
    "headline object",
    () => headline("body", matches("a"), any("x")),
    "OKM1120",
    'headline() does not accept `"x"` for its options.',
    "maxFragments",
  ],
  [
    "headline integer",
    () => headline("body", matches("a"), any({ maxWords: 1.5 })),
    "OKM1120",
    "headline() does not accept `1.5` for the option `maxWords`.",
    "whole number from 1 up",
  ],
  [
    "headline text",
    () => headline("body", matches("a"), any({ startSel: 5 })),
    "OKM1120",
    "headline() does not accept `5` for the option `startSel`.",
    '"<b>"',
  ],
  [
    "headline bounds",
    () => headline("body", matches("a"), { minWords: 9, maxWords: 9 }),
    "OKM1120",
    "headline() needs minWords less than maxWords.",
    "minWords defaults to 15",
  ],
  [
    "filters key",
    () => users.filters(any({ allow: {}, zzz: 1 })),
    "OKM1120",
    "filters() " + KEY + " `zzz`.",
    NAMES + " allow, sort, relations.",
  ],
  [
    "filters near miss",
    () => users.filters(any({ alow: {} })),
    "OKM1120",
    KEY + " `alow`.",
    "Did you mean `allow`?",
  ],
];

/** The forms that read a table: they run on a connected client. */
function reads(db: Handles): readonly Row[] {
  const u = db.users as Table;
  const find = (options: object): unknown => u.find({ limit: 5, ...options });
  const page = (options: object): unknown =>
    u.page({ limit: 5, orderBy: { id: "asc" }, ...options });
  const aggregate = (options: object): unknown => u.aggregate(options);
  const stream = (options: unknown): unknown =>
    (u.find({ limit: 5 }) as { stream(o: unknown): AsyncIterable<unknown> })
      .stream(options)
      [Symbol.asyncIterator]()
      .next();
  const nodesWalk = (walk: "ancestors" | "descendants", options: unknown): unknown =>
    (db.nodes as Table)[walk](ROOT, {
      relation: "children",
      ...(options as object),
    });
  return [
    [
      "find key",
      () => find({ zzz: 1 }),
      "OKM1120",
      "find() " + KEY + " `zzz`.",
      NAMES +
        " computed, ignore, include, limit, offset, orderBy, search, select, route, signal, timeout, where.",
    ],
    [
      "find near miss",
      () => find({ ordrBy: { id: "asc" } }),
      "OKM1120",
      KEY + " `ordrBy`.",
      "Did you mean `orderBy`?",
    ],
    [
      "one key",
      () => u.one({ where: { id: "x" }, zzz: 1 }),
      "OKM1120",
      "one() " + KEY + " `zzz`.",
      NAMES,
    ],
    [
      "one search",
      () => u.one({ where: { id: "x" }, search: "a" }),
      "OKM1120",
      "one() " + KEY + " `search`.",
      "Pass search to find() or count().",
    ],
    ["count key", () => u.count({ zzz: 1 }), "OKM1120", "count() " + KEY + " `zzz`.", NAMES],
    ["exists key", () => u.exists({ zzz: 1 }), "OKM1120", "exists() " + KEY + " `zzz`.", NAMES],
    [
      "limit text",
      () => find({ limit: "x" }),
      "OKM1120",
      'find() does not accept `"x"` for the option `limit`.',
      "Pass limit: 50, a whole number from 0 up.",
    ],
    [
      "limit negative",
      () => find({ limit: -1 }),
      "OKM1120",
      "find() does not accept `-1` for the option `limit`.",
      "Pass limit: 50",
    ],
    [
      "limit fraction",
      () => find({ limit: 1.5 }),
      "OKM1120",
      "find() does not accept `1.5` for the option `limit`.",
      "whole number from 0 up",
    ],
    [
      "offset negative",
      () => find({ offset: -1 }),
      "OKM1120",
      "find() does not accept `-1` for the option `offset`.",
      "Pass offset: 20, a whole number from 0 up.",
    ],
    [
      "orderBy item key",
      () => find({ orderBy: { name: { dir: "asc", zzz: 1 } } }),
      "OKM1120",
      "orderBy name " + KEY + " `zzz`.",
      NAMES + " dir, nulls.",
    ],
    [
      "orderBy item renamed",
      () => find({ orderBy: { name: { direction: "asc" } } }),
      "OKM1120",
      KEY + " `direction`. Did you mean `dir`?",
      "Use `dir`.",
    ],
    [
      "orderBy item dir",
      () => find({ orderBy: { name: { dir: "up" } } }),
      "OKM1120",
      "orderBy name must be asc or desc.",
      'Pass "asc" or "desc" for name.',
    ],
    [
      "orderBy item nulls",
      () => find({ orderBy: { name: { dir: "asc", nulls: "no" } } }),
      "OKM1120",
      "orderBy name nulls must be first or last.",
      'nulls: "first" or "last"',
    ],
    [
      "orderBy word",
      () => find({ orderBy: { name: "up" } }),
      "OKM1120",
      "orderBy name must be asc or desc.",
      'Pass "asc" or "desc" for name.',
    ],
    [
      "orderBy shape",
      () => find({ orderBy: "name" }),
      "OKM1120",
      "orderBy must be an object of fields.",
      'Pass orderBy: { name: "asc" }.',
    ],
    [
      "window orderBy item",
      () =>
        find({
          select: ["id", rowNumber({ orderBy: any({ id: { dir: "asc", zzz: 1 } }), as: "n" })],
        }),
      "OKM1120",
      "orderBy id " + KEY + " `zzz`.",
      NAMES + " dir, nulls.",
    ],
    [
      "search key",
      () => find({ search: { for: "a", zzz: 1 } }),
      "OKM1120",
      "search " + KEY + " `zzz`.",
      NAMES + " for, in, match, language.",
    ],
    [
      "include key",
      () => find({ include: { posts: { limit: 2, zzz: 1 } } }),
      "OKM1120",
      "include posts " + KEY + " `zzz`.",
      NAMES + " all, include, limit, orderBy, select, where.",
    ],
    [
      "include computed",
      () => find({ include: { posts: { limit: 2, computed: {} } } }),
      "OKM1120",
      "include posts " + KEY + " `computed`.",
      "Pass computed on the parent read",
    ],
    [
      "include limit",
      () => find({ include: { posts: { limit: "x" } } }),
      "OKM1120",
      'include posts does not accept `"x"` for the option `limit`.',
      "Pass limit: 50",
    ],
    [
      "include value",
      () => find({ include: { posts: "yes" } }),
      "OKM1120",
      'include does not accept `"yes"` for the relation `posts`.',
      "Pass include: { posts: true }",
    ],
    [
      "include shape",
      () => find({ include: ["posts"] }),
      "OKM1120",
      "include must be an object of relations.",
      "Pass include: { posts: true }",
    ],
    [
      "page key",
      () => page({ zzz: 1 }),
      "OKM1120",
      "page() " + KEY + " `zzz`.",
      NAMES + " computed, where, select, orderBy, limit, include, after,",
    ],
    [
      "page search",
      () => page({ search: "a" }),
      "OKM1120",
      "page() " + KEY + " `search`.",
      "Use find({ search, limit }) for one ranked list.",
    ],
    [
      "page limit text",
      () => page({ limit: "x" }),
      "OKM1120",
      'page() does not accept `"x"` for the option `limit`.',
      "Pass limit: 50",
    ],
    [
      "page limit zero",
      () => page({ limit: 0 }),
      "OKM1120",
      "page() does not accept `0` for the option `limit`.",
      "from 1 up.",
    ],
    [
      "aggregate key",
      () => aggregate({ count: true, zzz: 1 }),
      "OKM1120",
      "aggregate() " + KEY + " `zzz`.",
      NAMES + " where, groupBy, count,",
    ],
    [
      "aggregate count",
      () => aggregate({ count: 1 }),
      "OKM1120",
      "aggregate() does not accept `1` for the option `count`.",
      "Pass count: true",
    ],
    [
      "aggregate limit",
      () => aggregate({ groupBy: ["age"], limit: "x" }),
      "OKM1120",
      'aggregate() does not accept `"x"` for the option `limit`.',
      "Pass limit: 50",
    ],
    [
      "aggregate select key",
      () => aggregate({ select: { n: { sum: "age", zzz: 1 } } }),
      "OKM1120",
      "aggregate() select n " + KEY + " `zzz`.",
      NAMES + " count, sum, avg, min, max, distinct.",
    ],
    [
      "aggregate select two",
      () => aggregate({ select: { n: { sum: "age", max: "age" } } }),
      "OKM1120",
      "select n needs exactly one of",
      'Write select: { n: { sum: "amount" } }',
    ],
    [
      "aggregate select count",
      () => aggregate({ select: { n: { count: false } } }),
      "OKM1120",
      "aggregate() select n does not accept `false` for the option `count`.",
      "{ count: true }",
    ],
    [
      "aggregate select shape",
      () => aggregate({ select: [] }),
      "OKM1120",
      "select must be an object of named aggregates.",
      "one aggregate per name",
    ],
    [
      "aggregate groupBy item",
      () => aggregate({ groupBy: [{ zzz: 1 }], limit: 5 }),
      "OKM1120",
      "groupBy takes field names and bucket() calls.",
      "Pass groupBy:",
    ],
    [
      "aggregate groupBy shape",
      () => aggregate({ groupBy: "age", limit: 5 }),
      "OKM1120",
      "groupBy must be a list of field names.",
      'groupBy: ["status"]',
    ],
    [
      "aggregate hidden group",
      () => aggregate({ groupBy: ["secret"], limit: 5 }),
      "OKM1120",
      "Field secret is hidden, so groupBy cannot read it.",
      "Leave secret out of groupBy.",
    ],
    [
      "aggregate bucket",
      () => aggregate({ groupBy: [bucket("seenAt", "day", any({ as: "d", zzz: 1 }))], limit: 5 }),
      "OKM1120",
      "bucket() " + KEY + " `zzz`.",
      NAMES,
    ],
    [
      "bucket unit",
      () =>
        aggregate({
          groupBy: [bucket("seenAt", any("fortnight"), { as: "d", timeZone: "UTC" })],
          limit: 5,
        }),
      "OKM1120",
      "bucket() unit fortnight is not a time unit.",
      'such as bucket("seenAt", "day"',
    ],
    [
      "bucket zone",
      () => aggregate({ groupBy: [bucket("seenAt", "day", { as: "d" })], limit: 5 }),
      "OKM1120",
      "needs timeZone",
      "Pass { timeZone:",
    ],
    [
      "stream key",
      () => stream({ zzz: 1 }),
      "OKM1120",
      "stream() " + KEY + " `zzz`.",
      NAMES + " size.",
    ],
    [
      "stream renamed",
      () => stream({ batch: 5 }),
      "OKM1120",
      KEY + " `batch`. Did you mean `size`?",
      "Use `size`.",
    ],
    [
      "stream size",
      () => stream({ size: 0 }),
      "OKM1120",
      "stream() does not accept `0` for the option `size`.",
      "from 1 to 2147483647",
    ],
    [
      "stream options",
      () => stream("x"),
      "OKM1120",
      'stream() does not accept `"x"` for its options.',
      "Pass { size: 500 }",
    ],
    [
      "stream offset",
      () =>
        (u.find({ limit: 5, offset: -1 }) as { stream(): AsyncIterable<unknown> })
          .stream()
          [Symbol.asyncIterator]()
          .next(),
      "OKM1120",
      "stream() does not accept `-1` for the option `offset`.",
      "Pass offset: 20",
    ],
    [
      "distinct false",
      () => find({ distinct: false, select: ["name"] }),
      "OKM1120",
      "find() does not accept `false` for the option `distinct`.",
      "Pass distinct: true",
    ],
    [
      "distinct key",
      () => find({ distinct: true, select: ["name"], zzz: 1 }),
      "OKM1120",
      "find() " + KEY + " `zzz`.",
      NAMES,
    ],
    [
      "distinct both",
      () => find({ distinct: true, distinctOn: ["name"], select: ["name"] }),
      "OKM1120",
      "find() does not take distinctOn.",
      'Pass distinct: ["field"]',
    ],
    [
      "distinct include",
      () => find({ distinct: ["name"], orderBy: { name: "asc" }, include: { posts: true } }),
      "OKM1120",
      "distinct does not take include or search.",
      "separate call",
    ],
    [
      "walk key",
      () => nodesWalk("ancestors", { zzz: 1 }),
      "OKM1120",
      "ancestors() " + KEY + " `zzz`.",
      NAMES + " where, select, orderBy, limit, depth, self, relation,",
    ],
    [
      "walk depth",
      () => nodesWalk("descendants", { depth: -1 }),
      "OKM1120",
      "descendants() does not accept `-1` for the option `depth`.",
      "Pass depth: 3",
    ],
    [
      "walk self",
      () => nodesWalk("descendants", { self: "yes" }),
      "OKM1120",
      'descendants() does not accept `"yes"` for the option `self`.',
      "Pass self: true or self: false.",
    ],
    [
      "walk relation",
      () => nodesWalk("descendants", { relation: 5 }),
      "OKM1120",
      "descendants() does not accept `5` for the option `relation`.",
      'Pass relation: "',
    ],
    [
      "walk limit",
      () => nodesWalk("descendants", { limit: "x" }),
      "OKM1120",
      'descendants() does not accept `"x"` for the option `limit`.',
      "Pass limit: 50",
    ],
    [
      "walk options",
      () => (db.nodes as Table).ancestors(ROOT, "x"),
      "OKM1120",
      'ancestors() does not accept `"x"` for its options.',
      "Pass an object of",
    ],
    [
      "computed verb key",
      () =>
        find({
          computed: {
            n: (row: { posts: { count(o: unknown): unknown } }) => row.posts.count({ zzz: 1 }),
          },
        }),
      "OKM1120",
      "users.posts.count() " + KEY + " `zzz`.",
      NAMES + " distinct, where.",
    ],
    [
      "move key",
      () =>
        (db.tasks as Table).move("a", {
          before: "b",
          zzz: 1,
        }),
      "OKM1120",
      "move on tasks " + KEY + " `zzz`.",
      NAMES + " before, after.",
    ],
    [
      "move shape",
      () => (db.tasks as Table).move("a", "b"),
      "OKM1120",
      "move on tasks needs { before } or { after }.",
      "Pass { before: id }",
    ],
    [
      "search column",
      () =>
        (db.docs as Table).find({
          limit: 5,
          search: { for: "a", match: "zz" },
        }),
      "OKM1120",
      "search.match must be natural, any-word, all-words, phrase, or advanced.",
      "Use natural, any-word, all-words, phrase, or advanced.",
    ],
  ];
}

const DATABASE = [...reads({} as Handles)].length;

test("the helpers refuse an option they do not take, with the accepted set in the fix", async () => {
  await prove(helpers);
});

test("the matrix covers every read form once", () => {
  const labels = [...helpers, ...reads({} as Handles)].map(([label]) => label);
  expect(new Set(labels).size).toBe(labels.length);
  expect(DATABASE).toBeGreaterThan(55);
});

async function ddl(execute: (text: string) => Promise<unknown>, schemaName: string): Promise<void> {
  for (const statement of renderCatalog(app.catalog, schemaName)) await execute(statement);
}

test("a read refuses an option it does not take on PGlite", async () => {
  const pool = await openPglite();
  try {
    await ddl((text) => pool.execute(text), "public");
    const db = await connectPglite(pool, { schema: app });
    await db.connected;
    try {
      await prove(reads(db as unknown as Handles));
    } finally {
      await db.close();
    }
  } finally {
    await pool.close();
  }
}, 60_000);

const gate = await loadPostgresGate();

postgresTest(
  gate,
  "a read refuses an option it does not take on Postgres",
  async () => {
    await withPostgresSchema(async (sql, schemaName) => {
      await ddl((text) => sql.unsafe(text), schemaName);
      const db = connectPostgres(primaryUrl(), { schema: app, searchPath: schemaName, max: 1 });
      await db.connected;
      try {
        await prove(reads(db as unknown as Handles));
      } finally {
        await db.close();
      }
    });
  },
  60_000,
);
