/**
 * The palette's rules: fixed links, matching, highlighting, grouping, response
 * parsing, and the recent-pages list.
 */

import { expect, test } from "bun:test";

import handbookPaths from "./handbook-paths.json";
import type { SearchResult } from "./search-docs";
import {
  groupBySection,
  highlightParts,
  isErrorCodeHit,
  markdownPath,
  matchesLabel,
  matchLinks,
  parseRecent,
  parseSearchResults,
  pushRecent,
  RECENT_LIMIT,
  relevantResults,
  repoSearchHref,
  searchPageHref,
  SITE_LINKS,
  START_LINKS,
} from "./search-palette";

const hit = (title: string, section: string): SearchResult => ({
  title,
  url: `/docs/${title.toLowerCase()}`,
  markdown: "",
  summary: "",
  section,
  chip: "",
});

test("every start link is a handbook page and every id is unique", () => {
  const paths = new Set<string>(handbookPaths);
  for (const link of START_LINKS) expect(paths.has(link.href), link.href).toBe(true);
  const ids = [...START_LINKS, ...SITE_LINKS].map((link) => link.id);
  expect(new Set(ids).size).toBe(ids.length);
});

test("a query matches the start of a word in the title or the keywords", () => {
  expect(matchesLabel("chang", "Changelog", [])).toBe(true);
  expect(matchesLabel("release", "Changelog", ["release"])).toBe(true);
  expect(matchesLabel("log", "Changelog", [])).toBe(false);
  expect(matchesLabel("", "Changelog", [])).toBe(false);
  expect(matchLinks("github", SITE_LINKS).map((link) => link.id)).toEqual(["github"]);
  expect(matchLinks("llms.txt", SITE_LINKS).map((link) => link.id)).toEqual(["llms"]);
});

test("highlighting marks each query word and keeps the text whole", () => {
  const parts = highlightParts("Add a row policy to a table", "row POLICY");
  expect(parts.map((part) => part.text).join("")).toBe("Add a row policy to a table");
  expect(parts.filter((part) => part.mark).map((part) => part.text)).toEqual(["row", "policy"]);
  expect(highlightParts("plain", "")).toEqual([{ text: "plain", mark: false }]);
  expect(highlightParts("x (ab) c", "(ab)").some((part) => part.mark)).toBe(true);
});

test("groups keep the order of their best hit", () => {
  const groups = groupBySection([hit("A", "Schema"), hit("B", "Queries"), hit("C", "Schema")]);
  expect(groups.map((group) => group.section)).toEqual(["Schema", "Queries"]);
  expect(groups[0]?.results.map((item) => item.title)).toEqual(["A", "C"]);
});

test("an error code hit is told apart from a page", () => {
  expect(isErrorCodeHit(hit("OKM1101", "Reference"))).toBe(true);
  expect(isErrorCodeHit(hit("Errors", "Reference"))).toBe(false);
});

test("an exact error code drops the pages that only mention it", () => {
  const code = hit("OKM1101", "Reference");
  expect(relevantResults([code, hit("Guide", "Guides")])).toEqual([code]);
  const pages = [hit("Policies", "Schema"), hit("OKM1101", "Reference")];
  expect(relevantResults(pages)).toEqual(pages);
});

test("the API body is read without trusting it", () => {
  expect(parseSearchResults(null)).toEqual([]);
  expect(parseSearchResults({ results: "no" })).toEqual([]);
  const results = parseSearchResults({
    results: [{ title: "T", url: "/docs/t", markdown: "https://x.test/llms.mdx/docs/t.md" }, { title: 1 }, null],
  });
  expect(results).toHaveLength(1);
  expect(results[0]?.section).toBe("Pages");
  expect(markdownPath(results[0] as SearchResult)).toBe("/llms.mdx/docs/t.md");
  expect(markdownPath(hit("x", "y"))).toBe("");
});

test("recent pages are validated, deduplicated, and capped", () => {
  expect(parseRecent(null)).toEqual([]);
  expect(parseRecent("{not json")).toEqual([]);
  expect(parseRecent(JSON.stringify([{ title: "A", url: "/a" }, { title: "B", url: "https://evil.test" }, 3]))).toEqual([
    { title: "A", url: "/a" },
  ]);
  let list = pushRecent([], { title: "A", url: "/a" });
  list = pushRecent(list, { title: "B", url: "/b" });
  list = pushRecent(list, { title: "A again", url: "/a" });
  expect(list.map((page) => page.url)).toEqual(["/a", "/b"]);
  for (let index = 0; index < RECENT_LIMIT + 3; index += 1) list = pushRecent(list, { title: "n", url: `/n${String(index)}` });
  expect(list).toHaveLength(RECENT_LIMIT);
});

test("fallback links encode the query", () => {
  expect(searchPageHref("a b&c")).toBe("/search?q=a%20b%26c");
  expect(repoSearchHref("a b")).toContain("/search?q=a%20b&type=code");
});
