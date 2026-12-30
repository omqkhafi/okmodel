/**
 * How a scratch object reads SQL that names a managed type with its schema, and what the reprint
 * leaves alone: the schema as written, and so its hash.
 */

import { expect, test } from "bun:test";

import { catalogHash } from "../src/contracts/catalog/document.js";
import type { Catalog } from "../src/contracts/catalog/types.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { fn, trigger, triggerType } from "../src/dialects/pg/fn/index.js";
import { composite } from "../src/dialects/pg/composite.js";
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { rangeType } from "../src/dialects/pg/range-type.js";
import { withSearchStandIns } from "../src/dialects/pg/search-stand-in.js";
import { forStandIns } from "../src/dialects/pg/type-home.js";
import "../src/dialects/pg/policy.js";

const TYPES = [
  { name: "mood", schema: "public" },
  { name: "span", multirange: "span_multirange", schema: "public" },
  { name: "theirs" },
];

const read = (text: string): string => forStandIns(text, TYPES, "scratch").text;

test("a managed type loses its own schema, and the current one a replay renames it to", () => {
  expect(read(`'ok'::"public"."mood"`)).toBe(`'ok'::"mood"`);
  expect(read("'ok'::PUBLIC . Mood[]")).toBe("'ok'::Mood[]");
  expect(read("cast('ok' as scratch.mood)")).toBe("cast('ok' as mood)");
  expect(read("'{}'::public.span_multirange")).toBe("'{}'::span_multirange");
});

test("text that is not that type stays", () => {
  for (const text of [
    "'public.mood'",
    "$$ public.mood $$",
    "E'\\' public.mood'",
    "1 -- public.mood",
    "1 /* public.mood */",
    "'x'::other.mood",
    "'x'::public.theirs",
    "public.mood('x')",
    "public.mood.label",
    '"public.mood" = 1',
  ]) {
    expect(read(text)).toBe(text);
  }
});

test("a type the text names, with its schema or as a cast, is one to stand in for", () => {
  const named = (text: string): readonly string[] => forStandIns(text, TYPES, "public").named;
  expect(named("w <> ('bad'::public.mood)::text")).toEqual(["mood"]);
  expect(named("w <> ('bad'::mood)::text")).toEqual(["mood"]);
  expect(named("cast(w as span)")).toEqual(["span"]);
  expect(named("mood = 'mood'")).toEqual([]);
});

test("a reprinted argument default keeps the function's body as written with a search language", async () => {
  const stub = {
    version: 1,
    objects: [
      {
        kind: "searchLanguage",
        identity: {
          kind: "searchLanguage",
          namespace: { form: "static", name: "public" },
          name: "mine",
        },
        definition: {},
      },
      {
        kind: "function",
        identity: {
          kind: "function",
          namespace: { form: "static", name: "public" },
          name: "f",
          argTypes: ["text"],
        },
        definition: {
          body: "select to_tsvector('public.mine', x)",
          arguments: [{ name: "x", type: "text", default: "'a'" }],
        },
      },
    ],
  } as unknown as Catalog;
  const printed = await withSearchStandIns(stub, async (source) => ({
    ...source,
    objects: source.objects.map((object) =>
      object.kind === "function"
        ? {
            ...object,
            definition: {
              ...object.definition,
              arguments: [{ name: "x", type: "text", default: "'a'::text" }],
            },
          }
        : object,
    ),
  }));
  expect(printed.objects[1]?.definition).toEqual({
    body: "select to_tsvector('public.mine', x)",
    arguments: [{ name: "x", type: "text", default: "'a'::text" }],
  } as never);
});

function defaults(): Catalog {
  const mood = t.enum("mood", ["ok", "bad"]);
  const list = [
    { name: "x", type: t.text(), default: "a" },
    { name: "n", type: t.integer(), default: -5 },
    { name: "j", type: t.jsonb(), default: { a: 1 } },
    { name: "v", type: t.varchar(20), default: "b" },
    { name: "m", type: mood, default: "ok" },
  ] as const;
  const body = sql`select 1`;
  return schema({
    tables: [table("d", { id: t.identity(), m: mood })],
    functions: [
      fn("first", { arguments: list, returns: t.integer(), language: "sql", body }),
      fn("other", {
        namespace: "util",
        arguments: list,
        returns: t.integer(),
        language: "sql",
        body,
      }),
      fn("done", { kind: "procedure", arguments: list, language: "sql", body }),
    ],
  }).catalog;
}

function places(): Catalog {
  const bad = sql`'bad'::"public"."mood"`;
  const d = table(
    "d",
    {
      id: t.identity(),
      v: t.enum("mood", ["ok", "bad"]).default(sql`'ok'::public.mood`),
      w: t.domain("calm", t.text(), sql`value <> ('bad'::public.mood)::text`),
      fine: t.boolean().generated(() => sql`v <> ${bad}`),
    },
    {
      checks: { v: (c) => sql`${c.v} <> ${bad}` },
      indexes: (c) => [index(c.id).where(sql`${c.v} <> ${bad}`)],
      policies: () => ({ read: { for: "select", to: "public", using: sql`v <> ${bad}` } }),
    },
  );
  const keep = fn("keep", {
    returns: triggerType,
    dependsOn: [d],
    language: "plpgsql",
    body: sql`begin return new; end`,
  });
  const kept = trigger("d_keep", {
    on: d,
    timing: "before",
    events: ["update"],
    level: "row",
    calls: keep,
    when: sql`OLD.v <> ${bad}`,
  });
  const built = schema({ tables: [d], functions: [keep], triggers: [kept] }).catalog;
  sealGenerated(built);
  return built;
}

function otherTypes(): Catalog {
  return schema({
    tables: [
      table(
        "d",
        {
          id: t.identity(),
          r: rangeType("span", { subtype: t.integer() }),
          c: t.domain("calm", t.text(), sql`value <> 'x'`),
          pair: composite("pair", { a: t.integer() }),
        },
        { checks: { r: () => sql`r <@ '[1,9)'::"public"."span"` } },
      ),
    ],
  }).catalog;
}

function comments(): Catalog {
  const body = sql`select 1`;
  const made = { returns: t.integer(), language: "sql", body } as const;
  return schema({
    tables: [],
    functions: [
      fn("lab", { ...made, comment: "one" }),
      fn("lab", { ...made, namespace: "util", comment: "two" }),
    ],
  }).catalog;
}

test("the catalog hash of these schemas does not move", () => {
  expect({
    defaults: catalogHash(defaults()),
    places: catalogHash(places()),
    otherTypes: catalogHash(otherTypes()),
    comments: catalogHash(comments()),
    // The values `main` gives for the same schemas.
  }).toEqual({
    defaults: "ee406f0dce697587f9846b6b2553cbef4d9df7c6e71e6b6065927782ff545016",
    places: "4fd2afa2f53e90bfb155d7d74a427211ff76d913ad522b56a6249dc7ea8c4d72",
    otherTypes: "376974979c6e3f7da8e275e73b3c31aae5a3050f68c500f0d581127c9da666ad",
    comments: "77b9e136a2e533da7bbdf9704afadc6e4846dc7fb600225e79cfaf6362c1b6a5",
  });
});
