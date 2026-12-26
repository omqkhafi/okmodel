/** `searchLanguage()`: the declaration, the plan, and what each refuses, without a server. */

import { expect, test } from "bun:test";

import { catalog } from "../src/contracts/catalog/build.js";
import { catalogHash } from "../src/contracts/catalog/document.js";
import type { Catalog, SearchLanguageObject } from "../src/contracts/catalog/types.js";
import { OkmError } from "../src/contracts/error.js";
import { renderCatalog } from "../src/dialects/pg/ddl.js";
import { toTsvector } from "../src/dialects/pg/expr/index.js";
import { sealGenerated } from "../src/dialects/pg/generated-print.js";
import { index, schema, sql, table, t } from "../src/dialects/pg/index.js";
import { searchLanguage, type SearchLanguageOptions } from "../src/dialects/pg/search-language.js";
import { formatPlan, planMigration } from "../src/tooling/migrate/plan.js";
import { emitPull } from "../src/tooling/migrate/pull-emit.js";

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
