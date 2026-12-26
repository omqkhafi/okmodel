/** `searchLanguage()`: the declaration, the plan, and what each refuses, without a server. */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import {
  holdsSearchLanguageLiteral,
  readsSearchLanguage,
} from "../src/contracts/catalog/search-language.js";
import type { Catalog, SearchLanguageObject } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { toTsvector } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { standInStatements, withSearchStandIns } from "../src/dialects/pg/search-stand-in.js";
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { searchLanguage, type SearchLanguageOptions } from "../src/dialects/pg/search-language.js";
import { formatPlan, planMigration, type PlanStep } from "../src/tooling/migrate/plan.js";
import { emitPull } from "../src/tooling/migrate/pull-emit.js";
import { retargetSteps } from "../src/tooling/migrate/sandbox.js";

type Mapping = SearchLanguageOptions["mapping"];

function app(mapping?: Mapping, postgres?: number): Catalog {
  const language = searchLanguage("arabic_english", {
    copy: "arabic",
    ...(mapping === undefined ? {} : { mapping }),
  });
  const pages = table(
    "pages",
    {
      id: t.identity(),
      title: t.text(),
      filled: t.tsvector().nullable(),
      doc: t.tsvector().generated((c) => toTsvector(language, c.title)),
    },
    {
      indexes: (c) => [
        index(c.doc).using("gin"),
        index(toTsvector(language, c.title)).using("gin"),
      ],
    },
  );
  const built = schema({
    tables: [pages],
    searchLanguages: [language],
    ...(postgres === undefined ? {} : { minPostgres: postgres }),
  }).catalog;
  sealGenerated(built);
  return built;
}

function configuration(source: Catalog): SearchLanguageObject {
  const found = source.objects.find((object) => object.kind === "searchLanguage");
  if (found?.kind !== "searchLanguage") throw new Error("no configuration");
  return found;
}

function code(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OkmError) return `${error.code} ${error.message}`;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("copy fills every token the way the shipped configuration maps it", () => {
  const mapping = configuration(app()).definition.mapping;
  expect(mapping.asciiword).toEqual(["arabic_stem"]);
  expect(mapping.word).toEqual(["arabic_stem"]);
  expect(mapping.email).toEqual(["simple"]);
  expect(mapping.tag).toEqual([]);
  expect(Object.keys(mapping)).toHaveLength(22);
  const russian = searchLanguage("mine", { copy: "russian" }).contribute({
    form: "static",
    name: "public",
  }) as SearchLanguageObject;
  expect(russian.definition.mapping.asciiword).toEqual(["english_stem"]);
  expect(russian.definition.mapping.word).toEqual(["russian_stem"]);
  const simple = searchLanguage("mine", { copy: "simple" }).contribute({
    form: "static",
    name: "public",
  }) as SearchLanguageObject;
  expect(simple.definition.mapping.word).toEqual(["simple"]);
});

test("a name, a copy, and a token Postgres does not have are refused", () => {
  expect(code(() => searchLanguage("english", { copy: "english" }))).toContain("OKM1060");
  expect(code(() => searchLanguage("Mine", { copy: "english" }))).toContain("OKM1060");
  expect(code(() => searchLanguage("mine", { copy: "klingon" as "english" }))).toContain("copy");
  expect(
    code(() => searchLanguage("mine", { copy: "english", mapping: { blank: "simple" } as never })),
  ).toContain("blank");
  expect(
    code(() => searchLanguage("mine", { copy: "english", mapping: { word: "a b" } })),
  ).toContain("word");
});

test("a copy newer than minPostgres is refused", () => {
  const polish = searchLanguage("mine_polish", { copy: "polish" });
  const notes = table("notes", { id: t.identity() });
  expect(code(() => schema({ tables: [notes], searchLanguages: [polish] }).catalog)).toContain(
    "OKM1812",
  );
  expect(
    () => schema({ tables: [notes], searchLanguages: [polish], minPostgres: 19 }).catalog,
  ).not.toThrow();
});

test("the configuration is created before the table that reads it", () => {
  const source = app({ asciiword: "english_stem", url: [] });
  const statements = renderCatalog(source, "public");
  expect(statements[0]).toBe(
    'create text search configuration "public"."arabic_english" (parser = pg_catalog."default")',
  );
  expect(statements[1]).toBe(
    'alter text search configuration "public"."arabic_english" add mapping for asciiword with "english_stem"',
  );
  const kinds = planMigration({ before: catalog([]), after: source, name: "init" }).steps.map(
    (step) => step.kind,
  );
  expect(kinds.lastIndexOf("create-search-language")).toBeLessThan(kinds.indexOf("create-table"));
});

test("a mapping change alters it and computes every reader again", () => {
  const before = app({ asciiword: "simple", url: "simple" });
  const after = app({ asciiword: ["english_stem", "simple"], url: [], tag: "simple" });
  const older = planMigration({ before, after, name: "change" });
  const text = formatPlan(older);
  expect(text).toContain('alter mapping for asciiword with "english_stem", "simple"');
  expect(text).toContain('add mapping for tag with "simple"');
  expect(text).toContain("drop mapping for url");
  expect(text).toContain('drop column "doc", add column "doc"');
  expect(text).toContain('rename to "pages_expr_idx"');
  expect(older.warnings?.map((note) => note.summary).join(" ")).toContain("pages.filled");
  const newer = formatPlan(planMigration({ before, after, name: "change", postgres: 17 }));
  expect(newer).toContain('alter column "doc" set expression as');
});

test("a dictionary written without its schema is the same dictionary", () => {
  const before = app({ word: "extensions.unaccent" });
  const after = app({ word: "unaccent" });
  expect(planMigration({ before, after, name: "same" }).steps).toEqual([]);
});

test("the drop is the last step, and is refused while something declared reads it", () => {
  const before = app();
  const notes = table("pages", { id: t.identity(), title: t.text() });
  const after = schema({ tables: [notes] }).catalog;
  const steps = planMigration({ before, after, name: "remove" }).steps;
  expect(steps.at(-1)?.kind).toBe("drop-search-language");
  const reading = table(
    "pages",
    { id: t.identity(), title: t.text() },
    { checks: { words: () => sql`to_tsvector('public.arabic_english', title) is not null` } },
  );
  expect(
    code(() =>
      planMigration({ before, after: schema({ tables: [reading] }).catalog, name: "remove" }),
    ),
  ).toContain("cannot be dropped while constraint");
});

const READERS = [
  "'arabic_english'::regconfig",
  "'public.arabic_english' :: pg_catalog.regconfig",
  `'"app"."arabic_english"'::"pg_catalog"."regconfig"`,
  "('arabic_english'::text)::regconfig",
  "CAST('arabic_english' AS regconfig)",
  "cast('arabic_english'::text as pg_catalog.regconfig)",
  "regconfig 'arabic_english'",
  "to_tsvector('arabic_english', title)",
  "pg_catalog.to_tsvector ( 'app.arabic_english' , title)",
  `"pg_catalog"."to_tsvector"('arabic_english', title)`,
  "jsonb_to_tsvector('arabic_english', body, '[\"string\"]')",
  "to_tsquery('arabic_english', q)",
  "plainto_tsquery('arabic_english', q)",
  "phraseto_tsquery('arabic_english', q)",
  "websearch_to_tsquery('arabic_english', q)",
  "ts_headline('arabic_english', title, q)",
];

const PLAIN_TEXT = [
  "'arabic_english'",
  "'arabic_english'::text",
  "(lang = 'arabic_english'::text)",
  "lang in ('arabic_english', 'simple')",
  "to_tsvector('simple', 'arabic_english')",
  "to_tsquery('arabic_english')",
  "array_to_tsvector('arabic_english', x)",
  "select 'arabic_english' as lang",
  "'arabic_english_v2'::regconfig",
];

test("a literal used as a configuration is a reader", () => {
  for (const text of READERS) {
    expect(readsSearchLanguage({ expression: text }, "arabic_english"), text).toBe(true);
  }
});

test("plain text that equals the name is not a reader, and still holds the name", () => {
  for (const text of PLAIN_TEXT) {
    expect(readsSearchLanguage({ expression: text }, "arabic_english"), text).toBe(false);
  }
  expect(holdsSearchLanguageLiteral({ default: "'french'::text" }, "french")).toBe(true);
});

/** `pages` with text that equals `word` in a default, a check, and an index predicate. */
function words(word: string, mapping?: Mapping): Catalog {
  const language = searchLanguage("arabic_english", {
    copy: "arabic",
    ...(mapping === undefined ? {} : { mapping }),
  });
  const pages = table(
    "pages",
    { id: t.identity(), lang: t.text().default(word) },
    {
      indexes: (c) => [index(c.id).where(sql`lang = 'arabic_english'`)],
      checks: { known: () => sql`lang <> 'arabic_english_old' and lang <> 'arabic_english'` },
    },
  );
  return schema({ tables: [pages], searchLanguages: [language] }).catalog;
}

test("plain text neither rebuilds on a mapping change nor blocks the drop", () => {
  const before = words("arabic_english");
  const after = words("arabic_english", { asciiword: "english_stem" });
  const changed = planMigration({ before, after, name: "change" }).steps.map((step) => step.kind);
  expect(changed).toEqual(["alter-search-language"]);
  const pages = table("pages", { id: t.identity(), lang: t.text().default("arabic_english") });
  const removed = planMigration({ before, after: schema({ tables: [pages] }).catalog, name: "rm" });
  expect(removed.steps.at(-1)?.kind).toBe("drop-search-language");
});

test("the stand-in is not a name that plain text holds", () => {
  const [statement] = standInStatements(words("french"), [
    "select 'arabic_english'::regconfig, 'french'",
  ]);
  expect(statement).toBe("select 'german'::regconfig, 'french'");
  const [qualified] = standInStatements(words("french"), [
    "select to_tsvector('public.arabic_english', 'public.arabic_english')",
  ]);
  expect(qualified).toBe("select to_tsvector('german', 'public.arabic_english')");
});

test("a use that names the catalog schema compares the same as a bare one", async () => {
  const written = async (check: ReturnType<typeof sql>): Promise<Catalog> => {
    const language = searchLanguage("arabic_english", { copy: "arabic" });
    const pages = table(
      "pages",
      { id: t.identity(), title: t.text(), kept: t.text().default("public.arabic_english") },
      { checks: { words: () => check } },
    );
    const built = schema({ tables: [pages], searchLanguages: [language] }).catalog;
    return withSearchStandIns(built, (source) => Promise.resolve(source));
  };
  const bare = await written(sql`to_tsvector('arabic_english', title) is not null`);
  for (const check of [
    sql`to_tsvector('public.arabic_english', title) is not null`,
    sql`to_tsvector('"public"."arabic_english"', title) is not null`,
  ]) {
    expect(await written(check)).toEqual(bare);
  }
  expect(JSON.stringify(bare)).toContain("public.arabic_english");
  const other = await written(sql`to_tsvector('other.arabic_english', title) is not null`);
  expect(JSON.stringify(other)).toContain("to_tsvector('other.arabic_english', title)");
});

test("the verify replay retargets the schema of a configuration literal", () => {
  const step: PlanStep = {
    sql: [
      "select to_tsvector('app.x', 'app.x'), 'app.x'::regconfig",
      `'"app"."x"'::regconfig, 'app.y'::regconfig, 'other.x'::regconfig, 'x'::regconfig`,
    ].join(", "),
    class: "expand",
    action: "ddl",
    lock: "AccessShareLock",
    transactional: true,
  };
  const names = { members: new Set<string>(), configurations: new Set(["app\u0000x"]) };
  const [moved] = retargetSteps([step], "scratch", "app", new Map(), names);
  expect(moved?.sql).toBe(
    [
      "select to_tsvector('scratch.x', 'app.x'), 'scratch.x'::regconfig",
      `'"scratch"."x"'::regconfig, 'app.y'::regconfig, 'other.x'::regconfig, 'x'::regconfig`,
    ].join(", "),
  );
});

test("a value the schema does not list is refused when the catalog is printed", () => {
  const unlisted = searchLanguage("never_listed", { copy: "english" });
  const pages = table("pages", {
    id: t.identity(),
    title: t.text(),
    doc: t.tsvector().generated((c) => toTsvector(unlisted, c.title)),
  });
  const message = code(() => sealGenerated(schema({ tables: [pages] }).catalog));
  expect(message).toContain("never_listed");
  expect(message).toContain("schema does not list");
});

test("a schema without one keeps its catalog hash", () => {
  const notes = table("notes", { id: t.identity() });
  expect(catalogHash(schema({ tables: [notes], searchLanguages: [] }).catalog)).toBe(
    catalogHash(schema({ tables: [notes] }).catalog),
  );
});

test("pull writes a configuration from the closest shipped mapping", () => {
  const emitted = emitPull(app({ asciiword: "english_stem", email: [] }), {
    schemaFile: "/p/db/schema.ts",
    tablesDir: "/p/db/tables",
  });
  const schemaFile = emitted.files.find((file) => file.path === "/p/db/schema.ts")?.text;
  expect(schemaFile).toContain('import { searchLanguage } from "okmodel/pg/search";');
  expect(schemaFile).toContain(
    'searchLanguage("arabic_english", { copy: "arabic", mapping: { asciiword: ["english_stem"], email: [] } })',
  );
});
