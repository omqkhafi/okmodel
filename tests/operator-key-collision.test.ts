/**
 * No two statements share a plan-cache key.
 *
 * The cache serves a call from the first statement planned under its key. This
 * file plans every operator variant of `operator-variants.ts`, the extension
 * operators, and the order operators under several call shapes, without a
 * server. Whatever shares a key has to share the statement text. It is the
 * operator dimension of the plan-cache shape matrix.
 */

import { expect, test } from "bun:test";

import { pgTrgm } from "../src/dialects/pg/ext/pg-trgm.js";
import { pgvector } from "../src/dialects/pg/ext/pgvector.js";
import {
  headline,
  integer,
  matches,
  relevance,
  schema,
  table,
  text,
  tsvector,
} from "../src/dialects/pg/index.js";
import { bindCall, compileCall, type ReadCall } from "../src/runtime/plan.js";
import "../src/runtime/operator-sql.js";
import { FAMILIES, app } from "./operator-variants.js";

const vec = pgvector();
const trgm = pgTrgm();

const docs = table("docs", {
  id: integer().primaryKey(),
  name: text(),
  embedding: vec.vector(3),
  body: tsvector(),
  copy: text(),
});
const extended = schema({ casing: "snake", tables: [docs], extensions: [vec, trgm] });

type Extra = Pick<ReadCall, "where" | "orderBy" | "select">;

/** Where and order operators that live outside the core helpers. */
const EXTENSION_VARIANTS: readonly { readonly title: string; readonly extra: Extra }[] = [
  ...(["cosine", "l2", "ip"] as const).map((metric) => ({
    title: `within ${metric}`,
    extra: { where: { embedding: vec.within([1, 0, 0], { metric, max: 0.5 }) } },
  })),
  ...(["cosine", "l2", "ip"] as const).map((metric) => ({
    title: `nearest ${metric}`,
    extra: { orderBy: { embedding: vec.nearest([1, 0, 0], metric) } },
  })),
  { title: "similar", extra: { where: { name: trgm.similar("abc") } } },
  { title: "wordSimilar", extra: { where: { name: trgm.wordSimilar("abc") } } },
  { title: "distance", extra: { orderBy: { name: trgm.distance("abc") } } },
  { title: "similarity", extra: { orderBy: { name: trgm.similarity("abc") } } },
  { title: "relevance natural", extra: { orderBy: { body: relevance("deploy") } } },
  {
    title: "relevance cover",
    extra: { orderBy: { body: relevance("deploy", { rank: "cover" }) } },
  },
  {
    title: "relevance phrase",
    extra: { orderBy: { body: relevance("deploy ship", { match: "phrase" }) } },
  },
  {
    title: "relevance advanced",
    extra: { orderBy: { body: relevance("deploy | ship", { match: "advanced" }) } },
  },
  {
    title: "relevance language",
    extra: { orderBy: { body: relevance("deploy", { language: "simple" }) } },
  },
  {
    title: "headline",
    extra: {
      select: { snippet: headline("copy", matches("deploy")) },
    },
  },
];

/** How a variant sits in a call. */
const SHAPES: readonly {
  readonly name: string;
  readonly build: (extra: Extra) => Partial<ReadCall>;
}[] = [
  { name: "bare", build: (extra) => extra },
  { name: "select and limit", build: (extra) => ({ ...extra, select: ["id"], limit: 5 }) },
  { name: "offset", build: (extra) => ({ ...extra, limit: 5, offset: 10 }) },
];

type Planned = { readonly title: string; readonly text: string };

function plan(schemaOf: typeof app | typeof extended, tableName: string, call: Partial<ReadCall>) {
  const full: ReadCall = { op: "find", table: tableName, all: "test", ...call };
  const bound = bindCall(schemaOf as never, full);
  return { key: bound.key, text: compileCall(schemaOf as never, full, bound.key).text };
}

function collisions(planned: ReadonlyMap<string, Planned[]>): string[] {
  const found: string[] = [];
  for (const [key, group] of planned) {
    const texts = new Set(group.map((item) => item.text));
    if (texts.size > 1) {
      found.push(`${key}\n${group.map((item) => `  ${item.title}: ${item.text}`).join("\n")}`);
    }
  }
  return found;
}

for (const shape of SHAPES) {
  test(`core operators under the "${shape.name}" shape never share a key across different statements`, () => {
    const planned = new Map<string, Planned[]>();
    for (const family of FAMILIES) {
      for (const variant of family.variants) {
        const { key, text } = plan(app, "things", shape.build({ where: variant.where }));
        const group = planned.get(key) ?? [];
        group.push({ title: `${family.family} ${variant.title}`, text });
        planned.set(key, group);
      }
    }
    expect(planned.size).toBeGreaterThan(10);
    expect(collisions(planned)).toEqual([]);
  });

  test(`extension and order operators under the "${shape.name}" shape never share a key across different statements`, () => {
    const planned = new Map<string, Planned[]>();
    for (const variant of EXTENSION_VARIANTS) {
      const { key, text } = plan(extended, "docs", shape.build(variant.extra));
      const group = planned.get(key) ?? [];
      group.push({ title: variant.title, text });
      planned.set(key, group);
    }
    expect(planned.size).toBeGreaterThan(5);
    expect(collisions(planned)).toEqual([]);
  });
}
