/** `copy`, the token names, and `language` of `searchLanguage()` are typed. */

import { toTsvector } from "../src/dialects/pg/expr/index.js";
import { matches, relevance, schema, table, t } from "../src/dialects/pg/index.js";
import { searchLanguage } from "../src/dialects/pg/search-language.js";
import { connect } from "../src/runtime/pg/postgresjs.js";

const language = searchLanguage("arabic_english", {
  copy: "arabic",
  mapping: { asciiword: "english_stem", hword_part: ["unaccent", "english_stem"], tag: [] },
});

// @ts-expect-error not a shipped configuration
searchLanguage("mine", { copy: "klingon" });
// @ts-expect-error `copy` is required
searchLanguage("mine", {});
// @ts-expect-error not a token the parser reports to a configuration
searchLanguage("mine", { copy: "english", mapping: { blank: "simple" } });

const pages = table("pages", {
  id: t.id(),
  title: t.text(),
  doc: t.tsvector().generated((c) => toTsvector(language, c.title)),
});

const app = schema({ casing: "snake", tables: [pages], searchLanguages: [language] });

async function shapes(url: string): Promise<void> {
  const db = connect(url, { schema: app });
  await db.pages.find({ search: { for: "deploy", match: "any-word", language }, limit: 5 });
  await db.pages.find({ search: { for: "deploy", language: "english" }, limit: 5 });
  await db.pages.find({ where: { doc: matches("deploy", { language }) }, limit: 5 });
  await db.pages.find({ orderBy: { doc: relevance("deploy", { language }) }, limit: 5 });
  // @ts-expect-error a number is not a configuration
  await db.pages.find({ search: { for: "deploy", language: 1 }, limit: 5 });
}

void shapes;
