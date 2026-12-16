/**
 * A plan key names one statement: two reads that compile to different SQL never share a
 * fingerprint.
 *
 * The fingerprint is a hash of the plan key, and the key is what the plan cache looks a plan up
 * by. Every read below runs on a client of its own, so the plan is compiled, not found in a cache,
 * and its text is compared with the text of every other read that has the same fingerprint. The
 * reads change one thing each: a column, a filter, a sort, a window, an aggregate, a computed
 * value, a lock, a preset, the archive view, the tenant scope, a morph, a dotted path, an include.
 * PGlite only, so it needs no database server.
 */

import { expect, test } from "bun:test";

import { openClient, type Opened } from "../packages/harness/src/client-matrix.js";
import {
  between,
  fragment,
  gt,
  has,
  ident,
  inList,
  many,
  morph,
  morphMany,
  none,
  not,
  every,
  one,
  or,
  and,
  rank,
  rowNumber,
  runningTotal,
  schema,
  startsWith,
  t,
  table,
} from "../src/dialects/pg/index.js";
import { Lock, Wait } from "../src/runtime/lock-mode.js";
import { columnTenancy } from "../src/runtime/tenancy/index.js";
import { archivable } from "../src/runtime/traits/index.js";

/** What a read gives back: the statement and the fingerprint of its key. */
type Measured = { readonly text: string; readonly fingerprint: string };

/** A read to measure. `raw` is the client with no scope, for the reads that need none. */
type Variant = readonly [label: string, read: (db: any, raw: any) => unknown];

/** Measures a read handle: the SQL it compiles to, and the fingerprint of its key. */
async function measure(handle: unknown): Promise<Measured> {
  const read = handle as {
    sql(): PromiseLike<{ text: string }>;
    inspect(): PromiseLike<{ plan: { fingerprint: string } }>;
  };
  const { text } = await read.sql();
  const { plan } = await read.inspect();
  return { text, fingerprint: plan.fingerprint };
}

/**
 * Runs every variant on a client of its own and groups the statements by fingerprint.
 *
 * @param opened - The opened schema
 * @param variants - The reads
 * @param scope - Scopes a client for the reads that take a scoped one
 * @returns Fingerprints that name more than one statement, and reads that failed to build
 */
async function collisions(
  opened: Opened<never>,
  variants: readonly Variant[],
  scope: (client: any) => unknown,
): Promise<{ clashes: string[]; failed: string[] }> {
  const byFingerprint = new Map<string, Map<string, string[]>>();
  const failed: string[] = [];
  for (const [label, read] of variants) {
    const client = (await opened.fresh()) as any;
    try {
      // A read handle is awaitable and awaiting it runs the query, so look at it before awaiting.
      const result = read(scope(client), client) as { sql?: unknown };
      const measured: Measured =
        typeof result.sql === "function"
          ? await measure(result)
          : await (result as Promise<Measured>);
      const texts = byFingerprint.get(measured.fingerprint) ?? new Map<string, string[]>();
      texts.set(measured.text, [...(texts.get(measured.text) ?? []), label]);
      byFingerprint.set(measured.fingerprint, texts);
    } catch (error) {
      failed.push(`${label}: ${(error as Error).message}`);
    } finally {
      await client.close();
    }
  }
  const clashes: string[] = [];
  for (const [fingerprint, texts] of byFingerprint) {
    if (texts.size > 1)
      clashes.push(
        `${fingerprint}: ${[...texts.values()].map((labels) => labels.join(" | ")).join(" <> ")}`,
      );
  }
  return { clashes, failed };
}

const items = table(
  "items",
  {
    id: t.id({ supplied: true }),
    parentId: t.uuid().nullable().references("items"),
    a: t.integer().nullable(),
    b: t.integer().nullable(),
    label: t.text().nullable(),
    kind: t.text().nullable(),
  },
  { relations: { kids: many("items", "parentId"), parent: one("items", "parentId") } },
);
const plain = schema({ tables: [items] });

const L = { limit: 5, orderBy: { id: "asc" } } as const;

const aggregates: Record<string, object> = {
  sumA: { x: { sum: "a" } },
  sumB: { x: { sum: "b" } },
  avgA: { x: { avg: "a" } },
  minA: { x: { min: "a" } },
  maxA: { x: { max: "a" } },
  cntA: { x: { count: "a" } },
  cntB: { x: { count: "b" } },
  cntAd: { x: { count: "a", distinct: true } },
  cntAn: { x: { count: "a", distinct: false } },
  cnt: { x: { count: true } },
  two: { x: { sum: "a" }, y: { sum: "b" } },
  twoR: { y: { sum: "a" }, x: { sum: "b" } },
};

const computed: Record<string, Record<string, (u: any) => unknown>> = {
  cnt: { n: (u) => u.kids.count() },
  cntA: { n: (u) => u.kids.count({ where: { a: 1 } }) },
  cntNull: { n: (u) => u.kids.count({ where: { a: null } }) },
  cntGt: { n: (u) => u.kids.count({ where: { a: gt(1) } }) },
  cntDa: { n: (u) => u.kids.count({ distinct: ["a"] }) },
  cntDb: { n: (u) => u.kids.count({ distinct: ["b"] }) },
  ex: { n: (u) => u.kids.exists() },
  sumA: { n: (u) => u.kids.sum("a") },
  sumB: { n: (u) => u.kids.sum("b") },
  avgA: { n: (u) => u.kids.avg("a") },
  minA: { n: (u) => u.kids.min("a") },
  maxA: { n: (u) => u.kids.max("a") },
  maxB: { n: (u) => u.kids.max("b") },
  frag1: { n: (u) => u.kids.sum(fragment`${ident("a")} * 2`) },
  frag2: { n: (u) => u.kids.sum(fragment`${ident("a")} * 3`) },
  frag3: { n: (u) => u.kids.sum(fragment`${ident("b")} * 2`) },
  two: { n: (u) => u.kids.count(), m: (u) => u.kids.sum("a") },
  twoR: { m: (u) => u.kids.count(), n: (u) => u.kids.sum("a") },
  ratio: { n: (u) => fragment`${u.kids.sum("a")} / ${u.kids.count()}` },
  ratio2: { n: (u) => fragment`${u.kids.count()} / ${u.kids.sum("a")}` },
};

const relationOrders: Record<string, object> = {
  pa: { parent: { a: "asc" } },
  pb: { parent: { b: "asc" } },
  pad: { parent: { a: "desc" } },
  pan: { parent: { a: { dir: "asc", nulls: "first" } } },
  kc: { kids: { count: "asc" } },
};

const locks: Record<string, object> = {
  update: { lock: Lock.update },
  share: { lock: Lock.share },
  nowait: { lock: Lock.update, wait: Wait.nowait },
  skip: { lock: Lock.update, wait: Wait.skip },
};

const plainVariants: Variant[] = [
  ["count distinct a", (d) => d.items.count({ distinct: ["a"] })],
  ["count distinct b", (d) => d.items.count({ distinct: ["b"] })],
  ["count distinct true", (d) => d.items.count({ distinct: true })],
  ["distinct a", (d) => d.items.find({ distinct: ["a"], orderBy: { a: "asc" }, limit: 5 })],
  ["distinct b", (d) => d.items.find({ distinct: ["b"], orderBy: { b: "asc" }, limit: 5 })],
  ["distinct sel a", (d) => d.items.find({ distinct: true, select: ["a"], limit: 5 })],
  ["distinct sel b", (d) => d.items.find({ distinct: true, select: ["b"], limit: 5 })],
  [
    "win sum a",
    (d) =>
      d.items.find({
        select: ["id", runningTotal("a", { orderBy: { id: "asc" }, as: "t" })],
        ...L,
      }),
  ],
  [
    "win sum b",
    (d) =>
      d.items.find({
        select: ["id", runningTotal("b", { orderBy: { id: "asc" }, as: "t" })],
        ...L,
      }),
  ],
  [
    "win rn",
    (d) => d.items.find({ select: ["id", rowNumber({ orderBy: { id: "asc" }, as: "t" })], ...L }),
  ],
  [
    "win rank",
    (d) => d.items.find({ select: ["id", rank({ orderBy: { id: "asc" }, as: "t" })], ...L }),
  ],
  [
    "win rank order a",
    (d) => d.items.find({ select: ["id", rank({ orderBy: { a: "asc" }, as: "t" })], ...L }),
  ],
  [
    "win rank order b",
    (d) => d.items.find({ select: ["id", rank({ orderBy: { b: "asc" }, as: "t" })], ...L }),
  ],
  [
    "win rank part a",
    (d) =>
      d.items.find({
        select: ["id", rank({ partitionBy: ["a"], orderBy: { id: "asc" }, as: "t" })],
        ...L,
      }),
  ],
  [
    "win rank part b",
    (d) =>
      d.items.find({
        select: ["id", rank({ partitionBy: ["b"], orderBy: { id: "asc" }, as: "t" })],
        ...L,
      }),
  ],
  [
    "agg having gt",
    (d) =>
      d.items.aggregate({
        groupBy: ["a"],
        select: { n: { count: true } },
        having: { n: gt(1) },
        limit: 5,
      }),
  ],
  [
    "agg having eq",
    (d) =>
      d.items.aggregate({
        groupBy: ["a"],
        select: { n: { count: true } },
        having: { n: 1 },
        limit: 5,
      }),
  ],
  [
    "agg order n",
    (d) =>
      d.items.aggregate({
        groupBy: ["a"],
        select: { n: { count: true }, m: { count: true } },
        orderBy: { n: "asc" },
        limit: 5,
      }),
  ],
  [
    "agg order m",
    (d) =>
      d.items.aggregate({
        groupBy: ["a"],
        select: { n: { count: true }, m: { count: true } },
        orderBy: { m: "asc" },
        limit: 5,
      }),
  ],
  [
    "agg order a",
    (d) =>
      d.items.aggregate({
        groupBy: ["a"],
        select: { n: { count: true }, m: { count: true } },
        orderBy: { a: "asc" },
        limit: 5,
      }),
  ],
  [
    "agg where a",
    (d) => d.items.aggregate({ select: { n: { count: true } }, where: { a: 1 }, limit: 5 }),
  ],
  [
    "agg where null",
    (d) => d.items.aggregate({ select: { n: { count: true } }, where: { a: null }, limit: 5 }),
  ],
  [
    "computed where thr",
    (d) => d.items.find({ computed: computed.cnt, where: { n: gt(1) }, ...L }),
  ],
  [
    "computed where thr2",
    (d) => d.items.find({ computed: computed.cnt, where: { n: gt(2) }, ...L }),
  ],
  ["rel where has", (d) => d.items.find({ where: { kids: has({ a: 1 }) }, ...L })],
  ["page a", (d) => d.items.page({ orderBy: { a: "asc" }, limit: 2 })],
  ["page b", (d) => d.items.page({ orderBy: { b: "asc" }, limit: 2 })],
  ["page sel", (d) => d.items.page({ orderBy: { id: "asc" }, select: ["a"], limit: 2 })],
  ["page sel2", (d) => d.items.page({ orderBy: { id: "asc" }, select: ["b"], limit: 2 })],
  ["page pr", (d) => d.items.page({ orderBy: { parent: { a: "asc" } }, limit: 2 })],
  ["page pr b", (d) => d.items.page({ orderBy: { parent: { b: "asc" } }, limit: 2 })],
  [
    "desc",
    (d) =>
      d.items.descendants("00000000-0000-4000-8000-000000000001", { relation: "kids", limit: 5 }),
  ],
  [
    "desc d",
    (d) =>
      d.items.descendants("00000000-0000-4000-8000-000000000001", {
        relation: "kids",
        limit: 5,
        select: ["a"],
      }),
  ],
  [
    "desc d2",
    (d) =>
      d.items.descendants("00000000-0000-4000-8000-000000000001", {
        relation: "kids",
        limit: 5,
        select: ["b"],
      }),
  ],
  [
    "anc",
    (d) =>
      d.items.ancestors("00000000-0000-4000-8000-000000000001", { relation: "parent", limit: 5 }),
  ],
  ...Object.entries(aggregates).map(([name, select]): Variant => [
    `aggregate ${name}`,
    (d) => d.items.aggregate({ select, limit: 5 }),
  ]),
  ...[["a"], ["b"], ["a", "b"], ["b", "a"], ["label"], ["kind"]].map((groupBy): Variant => [
    `aggregate group ${groupBy.join(",")}`,
    (d) => d.items.aggregate({ groupBy, select: { n: { count: true } }, limit: 5 }),
  ]),
  ...Object.entries(computed).flatMap(([name, spec]): Variant[] => [
    [`computed ${name}`, (d) => d.items.find({ computed: spec, ...L })],
    [`computed page ${name}`, (d) => d.items.find({ computed: spec, ...L, orderBy: { n: "asc" } })],
  ]),
  ...Object.entries(relationOrders).map(([name, orderBy]): Variant => [
    `order by relation ${name}`,
    (d) => d.items.find({ orderBy, limit: 5 }),
  ]),
  ...Object.entries(locks).map(([name, options]): Variant => [
    `lock ${name}`,
    (_d, raw) =>
      raw.tx(async (tx: any) =>
        measure(tx.items.find({ ...options, limit: 2, orderBy: { id: "asc" } })),
      ),
  ]),
];

const TENANT = "01890c5a-8f0e-7c3a-9b2d-6e4f1a0b9d01";

const orgs = table(
  "orgs",
  {
    id: t.id({ supplied: true }),
    name: t.text(),
    rank: t.integer().nullable(),
    doc: t.tsvector(),
    doc2: t.tsvector(),
    secret: t.text().nullable().hidden(),
  },
  {
    traits: [archivable()],
    presets: {
      top: (q) => q.where({ rank: 0 }),
      second: (q) => q.where({ rank: 1 }),
      byName: (q, name: string) => q.where({ name }),
    },
    relations: { tasks: many("tasks", "orgId"), comments: morphMany("comments", "commentable") },
  },
);
const tasks = table(
  "tasks",
  {
    id: t.id({ supplied: true }),
    orgId: t.uuid().references("orgs"),
    title: t.text(),
    pts: t.integer().nullable(),
  },
  {
    traits: [archivable()],
    relations: { org: one("orgs", "orgId"), comments: morphMany("comments", "commentable") },
  },
);
const comments = table(
  "comments",
  {
    id: t.id({ supplied: true }),
    body: t.text(),
    commentableType: t.text(),
    commentableId: t.uuid(),
  },
  { relations: { commentable: morph(["tasks", "orgs"]) } },
);
const tenanted = schema({
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "uuid" }),
  tables: [orgs, tasks, comments],
});

const tenantVariants: Variant[] = [
  ["scoped", (d) => d.orgs.find(L)],
  ["active", (d) => d.orgs.find(L)],
  ["with archived", (d) => d.orgs.withArchived().find(L)],
  ["only archived", (d) => d.orgs.onlyArchived().find(L)],
  ["preset top", (d) => d.orgs.top().find(L)],
  ["preset second", (d) => d.orgs.second().find(L)],
  ["preset byName a", (d) => d.orgs.byName("a").find(L)],
  ["preset top+second", (d) => d.orgs.top().second().find(L)],
  ["preset second+top", (d) => d.orgs.second().top().find(L)],
  ["preset top count", (d) => d.orgs.top().count({})],
  ["preset second count", (d) => d.orgs.second().count({})],
  ["count", (d) => d.orgs.count({})],
  ["exists", (d) => d.orgs.exists({ where: { rank: 1 } })],
  ["exists null", (d) => d.orgs.exists({ where: { rank: null } })],
  ["search a", (d) => d.orgs.find({ search: { for: "x", in: "doc" }, limit: 5 })],
  ["search b", (d) => d.orgs.find({ search: { for: "x", in: "doc2" }, limit: 5 })],
  [
    "search match",
    (d) => d.orgs.find({ search: { for: "x", in: "doc", match: "phrase" }, limit: 5 }),
  ],
  [
    "search lang",
    (d) => d.orgs.find({ search: { for: "x", in: "doc", language: "simple" }, limit: 5 }),
  ],
  ["search count a", (d) => d.orgs.count({ search: { for: "x", in: "doc" } })],
  ["search count b", (d) => d.orgs.count({ search: { for: "x", in: "doc2" } })],
  [
    "search order",
    (d) => d.orgs.find({ search: { for: "x", in: "doc" }, orderBy: { name: "asc" }, limit: 5 }),
  ],
  ["morph include", (d) => d.comments.find({ include: { commentable: true }, ...L })],
  [
    "morph include sel",
    (d) => d.comments.find({ select: ["id"], include: { commentable: true }, ...L }),
  ],
  ["morphMany org", (d) => d.orgs.find({ include: { comments: { limit: 3 } }, ...L })],
  ["morphMany task", (d) => d.tasks.find({ include: { comments: { limit: 3 } }, ...L })],
  ["task org", (d) => d.tasks.find({ include: { org: true }, ...L })],
  ["task org sel", (d) => d.tasks.find({ include: { org: { select: ["id"] } }, ...L })],
  ["org tasks", (d) => d.orgs.find({ include: { tasks: { limit: 3 } }, ...L })],
  ["org tasks arch", (d) => d.orgs.withArchived().find({ include: { tasks: { limit: 3 } }, ...L })],
  ["org tasks sel", (d) => d.orgs.find({ include: { tasks: { limit: 3, select: ["id"] } }, ...L })],
  [
    "org tasks sel pts",
    (d) => d.orgs.find({ include: { tasks: { limit: 3, select: ["pts"] } }, ...L }),
  ],
  ["org tasks all", (d) => d.orgs.find({ include: { tasks: { all: "reason" } }, ...L })],
  ["org tasks l3", (d) => d.orgs.find({ include: { tasks: { limit: 3 } }, ...L })],
  ["org tasks l4", (d) => d.orgs.find({ include: { tasks: { limit: 4 } }, ...L })],
  ["org tasks where has", (d) => d.orgs.find({ where: { tasks: has({ pts: 1 }) }, ...L })],
  ["org tasks where has null", (d) => d.orgs.find({ where: { tasks: has({ pts: null }) }, ...L })],
  ["org tasks where has gt", (d) => d.orgs.find({ where: { tasks: has({ pts: gt(1) }) }, ...L })],
  ["org tasks where none", (d) => d.orgs.find({ where: { tasks: none({ pts: 1 }) }, ...L })],
  ["org tasks where every", (d) => d.orgs.find({ where: { tasks: every({ pts: 1 }) }, ...L })],
  ["org tasks where has empty", (d) => d.orgs.find({ where: { tasks: has({}) }, ...L })],
  [
    "org tasks where has nested",
    (d) => d.orgs.find({ where: { tasks: has({ org: has({ rank: 1 }) }) }, ...L }),
  ],
  ["task where org", (d) => d.tasks.find({ where: { org: has({ rank: 1 }) }, ...L })],
  ["task where org null", (d) => d.tasks.find({ where: { org: has({ rank: null }) }, ...L })],
  ["dot org.rank", (d) => d.tasks.find({ where: { "org.rank": 1 }, limit: 5 })],
  ["dot org.name", (d) => d.tasks.find({ where: { "org.name": "x" }, limit: 5 })],
  ["dot org.rank gt", (d) => d.tasks.find({ where: { "org.rank": gt(1) }, limit: 5 })],
  ["dot sel", (d) => d.tasks.find({ select: ["id", "org.name"], limit: 5 })],
  ["dot sel2", (d) => d.tasks.find({ select: ["id", "org.rank"], limit: 5 })],
  ["dot order", (d) => d.tasks.find({ orderBy: { "org.name": "asc" }, limit: 5 })],
  ["dot order2", (d) => d.tasks.find({ orderBy: { "org.rank": "asc" }, limit: 5 })],
  ["order rel a", (d) => d.tasks.find({ orderBy: { org: { name: "asc" } }, limit: 5 })],
  ["order rel b", (d) => d.tasks.find({ orderBy: { org: { rank: "asc" } }, limit: 5 })],
  [
    "order rel nulls",
    (d) => d.tasks.find({ orderBy: { org: { rank: { dir: "asc", nulls: "first" } } }, limit: 5 }),
  ],
  [
    "order rel two",
    (d) => d.tasks.find({ orderBy: { org: { rank: "asc", name: "asc" } }, limit: 5 }),
  ],
  [
    "order rel two b",
    (d) => d.tasks.find({ orderBy: { org: { name: "asc", rank: "asc" } }, limit: 5 }),
  ],
  [
    "order rel + col",
    (d) => d.tasks.find({ orderBy: { org: { rank: "asc" }, pts: "asc" }, limit: 5 }),
  ],
  [
    "order col + rel",
    (d) => d.tasks.find({ orderBy: { pts: "asc", org: { rank: "asc" } }, limit: 5 }),
  ],
  ["order many count", (d) => d.orgs.find({ orderBy: { tasks: { count: "asc" } }, limit: 5 })],
  [
    "order many count desc",
    (d) => d.orgs.find({ orderBy: { tasks: { count: "desc" } }, limit: 5 }),
  ],
  [
    "order many count where",
    (d) => d.orgs.find({ orderBy: { tasks: { count: "asc" } }, where: { rank: 1 }, limit: 5 }),
  ],
  ["rel page org", (d) => d.tasks.page({ orderBy: { org: { name: "asc" } }, limit: 2 })],
  ["rel page org b", (d) => d.tasks.page({ orderBy: { org: { rank: "asc" } }, limit: 2 })],
  [
    "rel page org sel",
    (d) => d.tasks.page({ orderBy: { org: { rank: "asc" } }, select: ["id"], limit: 2 }),
  ],
  [
    "rel page org sel2",
    (d) => d.tasks.page({ orderBy: { org: { rank: "asc" } }, select: ["pts"], limit: 2 }),
  ],
  ["find offset 1", (d) => d.orgs.find({ ...L, offset: 1 })],
  ["find offset 0", (d) => d.orgs.find({ ...L, offset: 0 })],
  ["find limit 6", (d) => d.orgs.find({ limit: 6, orderBy: { id: "asc" } })],
  ["find all", (d) => d.orgs.find({ orderBy: { id: "asc" } }).all("because")],
  ["find all b", (d) => d.orgs.find({ orderBy: { id: "asc" } }).all("because 2")],
  ["in 1", (d) => d.orgs.find({ where: { rank: inList([1]) }, ...L })],
  ["in 2", (d) => d.orgs.find({ where: { rank: inList([1, 2]) }, ...L })],
  ["between", (d) => d.orgs.find({ where: { rank: between(1, 2) }, ...L })],
  ["startsWith", (d) => d.orgs.find({ where: { name: startsWith("a") }, ...L })],
  ["or", (d) => d.orgs.find({ where: or([{ rank: 1 }, { name: "x" }]), ...L })],
  ["or2", (d) => d.orgs.find({ where: or([{ rank: 1 }, { name: "x" }, { rank: 2 }]), ...L })],
  ["or swap", (d) => d.orgs.find({ where: or([{ name: "x" }, { rank: 1 }]), ...L })],
  ["and", (d) => d.orgs.find({ where: and([{ rank: 1 }, { name: "x" }]), ...L })],
  ["not", (d) => d.orgs.find({ where: { rank: not(1) }, ...L })],
  ["not null", (d) => d.orgs.find({ where: { rank: not(null) }, ...L })],
  ["one id", (d) => d.orgs.one({ where: { id: "00000000-0000-4000-8000-000000000001" } })],
  ["one name", (d) => d.orgs.one({ where: { name: "x" } })],
  ["select a", (d) => d.orgs.find({ select: ["id", "name"], ...L })],
  ["select b", (d) => d.orgs.find({ select: ["id", "rank"], ...L })],
  ["select b rev", (d) => d.orgs.find({ select: ["rank", "id"], ...L })],
  ["select hidden", (d) => d.orgs.find({ select: ["secret"] as never, ...L })],
  ["computed on org a", (d) => d.orgs.find({ computed: { n: (u: any) => u.tasks.count() }, ...L })],
  [
    "computed on org b",
    (d) => d.orgs.find({ computed: { n: (u: any) => u.tasks.sum("pts") }, ...L }),
  ],
  [
    "computed + include",
    (d) =>
      d.orgs.find({
        computed: { n: (u: any) => u.tasks.count() },
        include: { tasks: { limit: 2 } },
        ...L,
      }),
  ],
  [
    "computed + include sel",
    (d) =>
      d.orgs.find({
        computed: { n: (u: any) => u.tasks.count() },
        include: { tasks: { limit: 2, select: ["id"] } },
        ...L,
      }),
  ],
  [
    "computed + include nested",
    (d) =>
      d.orgs.find({
        computed: { n: (u: any) => u.tasks.count() },
        include: { tasks: { limit: 2, include: { org: true } } },
        ...L,
      }),
  ],
  [
    "computed + include nested sel",
    (d) =>
      d.orgs.find({
        computed: { n: (u: any) => u.tasks.count() },
        include: { tasks: { limit: 2, include: { org: { select: ["id"] } } } },
        ...L,
      }),
  ],
  [
    "window + include",
    (d) => d.orgs.find({ select: ["id"], include: { tasks: { limit: 2, select: ["id"] } }, ...L }),
  ],
  [
    "agg tasks",
    (d) => d.tasks.aggregate({ groupBy: ["org.name"], select: { n: { count: true } }, limit: 5 }),
  ],
  [
    "agg tasks b",
    (d) => d.tasks.aggregate({ groupBy: ["org.rank"], select: { n: { count: true } }, limit: 5 }),
  ],
  [
    "agg arch",
    (d) => d.orgs.withArchived().aggregate({ select: { n: { count: true } }, limit: 5 }),
  ],
  ["agg active", (d) => d.orgs.aggregate({ select: { n: { count: true } }, limit: 5 })],
  ["agg preset", (d) => d.orgs.top().aggregate({ select: { n: { count: true } }, limit: 5 })],
  ["unscoped", (_d, raw) => raw.unscoped("audit").orgs.find(L)],
];

test("a plan key names one statement, on a schema without tenancy", async () => {
  const opened = await openClient("PGlite", plain);
  try {
    const { clashes, failed } = await collisions(
      opened as never,
      plainVariants,
      (client) => client,
    );
    expect(failed).toEqual([]);
    expect(clashes).toEqual([]);
  } finally {
    await opened.close();
  }
}, 120_000);

test("a plan key names one statement, with tenancy, archive, presets, search, and morph", async () => {
  const opened = await openClient("PGlite", tenanted);
  try {
    const { clashes, failed } = await collisions(opened as never, tenantVariants, (client) =>
      client.for({ tenantId: TENANT }),
    );
    expect(failed).toEqual([]);
    expect(clashes).toEqual([]);
  } finally {
    await opened.close();
  }
}, 120_000);
