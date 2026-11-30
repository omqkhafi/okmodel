/**
 * The handbook section gate: a feature heading has prose and a program that shows the feature.
 *
 * The negative proofs run on the real `index.partial` section of the Indexes page, edited in
 * memory. A gate that can only fail when generated text is stale would pass all three.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  ANCHOR_OVERRIDES,
  MIN_PROSE_WORDS,
  MAX_ANCHOR_SHARE,
  anchorShareProblems,
  anchorShares,
  anchorsFor,
  fenceHolds,
  handbookSectionProblems,
  handbookSections,
  repeatedSectionSentenceProblems,
  sectionProblems,
  sectionsOf,
  wordCount,
  wordsOf,
  type Section,
} from "../scripts/docs-sections.js";
import { repoRoot } from "../scripts/root.js";
import { POSTGRES_FEATURES } from "../src/tooling/capabilities/postgres.js";

const root = repoRoot();
const PAGE = "schema/indexes.mdx";

/** The real `index.partial` section, as the page writes it today. */
function partialSection(): Section {
  const text = readFileSync(join(root, "site/content/docs", PAGE), "utf8");
  const found = sectionsOf(text, PAGE).find((section) => section.feature === "index.partial");
  if (found === undefined) throw new Error("the Indexes page has no index.partial heading");
  return found;
}

test("the real index.partial section passes the gate", () => {
  const section = partialSection();
  expect(sectionProblems(section)).toEqual([]);
  expect(wordCount(section.prose)).toBeGreaterThanOrEqual(MIN_PROSE_WORDS);
  expect(section.fences.length).toBeGreaterThan(0);
});

test("(a) the index.partial section with its fences removed fails", () => {
  const problems = sectionProblems({ ...partialSection(), fences: [] });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("has no code fence");
});

test("(b) the index.partial section with an unrelated program in its fence fails", () => {
  const unrelated = [
    'import { index, schema, table, t } from "okmodel/pg";',
    'const notes = table("notes", { id: t.identity(), title: t.text() }, {',
    "  indexes: (columns) => [index(columns.title).with({ fillfactor: 90 })],",
    "});",
    "export const app = schema({ tables: [notes] });",
  ].join("\n");
  const problems = sectionProblems({ ...partialSection(), fences: [unrelated] });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("has no fence that shows where");
});

test("(c) the index.partial section with its prose shortened below the floor fails", () => {
  const short = "A partial index keeps only some rows.";
  const problems = sectionProblems({ ...partialSection(), prose: short });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(`needs ${String(MIN_PROSE_WORDS)}`);
});

test("a section that repeats another section's sentence fails", () => {
  const section = partialSection();
  const copy: Section = { ...section, path: "other.mdx", line: 1, feature: undefined };
  const problems = repeatedSectionSentenceProblems([section, copy]);
  expect(problems.length).toBeGreaterThan(0);
  expect(problems[0]).toContain("sentence repeated");
});

test("a heading without a feature marker is not gated", () => {
  const section: Section = { ...partialSection(), feature: undefined, fences: [], prose: "" };
  expect(sectionProblems(section)).toEqual([]);
});

test("a section runs to the next heading of any level and ignores a heading inside a fence", () => {
  const text = [
    "---",
    'title: "T"',
    "---",
    '## One [feature="index.partial"]',
    "",
    "Prose here.",
    "",
    "```ts",
    "# not a heading",
    "index(c.title).where({ a: 1 });",
    "```",
    "",
    "### Child",
    "",
    "Child prose.",
  ].join("\n");
  const sections = sectionsOf(text, "t.mdx");
  expect(sections.map((section) => section.title)).toEqual(["One", "Child"]);
  expect(sections[0]?.fences).toHaveLength(1);
  expect(sections[0]?.prose).toBe("Prose here.");
  expect(sections[1]?.fences).toEqual([]);
});

test("the anchor is the last key segment or the heading, split into words", () => {
  expect(wordsOf("nullsNotDistinct")).toEqual(["nulls", "not", "distinct"]);
  expect(wordsOf("rowCount")).toEqual(["row", "count"]);
  expect(wordsOf("NULLS NOT DISTINCT")).toEqual(["nulls", "not", "distinct"]);
  expect(anchorsFor("index.nullsNotDistinct", "Nulls not distinct")).toEqual([
    [["nulls", "not", "distinct"]],
    [["nulls", "not", "distinct"]],
  ]);
  expect(
    fenceHolds("index(c.a).unique({ nullsNotDistinct: true })", ["nulls", "not", "distinct"]),
  ).toBe(true);
  expect(
    fenceHolds("create unique index x nulls not distinct;", ["nulls", "not", "distinct"]),
  ).toBe(true);
  expect(fenceHolds("index(c.a).unique()", ["nulls", "not", "distinct"])).toBe(false);
  expect(fenceHolds("rowsCounted", ["row", "count"])).toBe(false);
});

test("every anchor override is a registry key with a reason and a heading", () => {
  const headings = new Set(handbookSections(root).flatMap((section) => section.feature ?? []));
  for (const [key, override] of Object.entries(ANCHOR_OVERRIDES)) {
    expect(Object.hasOwn(POSTGRES_FEATURES, key), `${key} is not a registry key`).toBe(true);
    expect(override.reason.trim().length, `${key} has no reason`).toBeGreaterThan(20);
    expect(override.anchors.length, `${key} has no anchor`).toBeGreaterThan(0);
    expect(headings.has(key), `${key} has an override and no heading`).toBe(true);
  }
});

test("every feature heading has prose and a program that shows it", () => {
  expect(handbookSectionProblems(root)).toEqual([]);
});

/** A fence from another page that holds the word `table` and nothing of the named options. */
function otherPageFence(path: string, without: readonly string[]): string {
  for (const section of handbookSections(root)) {
    if (section.path === path) continue;
    for (const fence of section.fences) {
      const words = wordsOf(fence);
      if (words.includes("table") && !without.some((word) => words.includes(word))) return fence;
    }
  }
  throw new Error("no fence holds the word table and none of the options");
}

function realSection(page: string, key: string): Section {
  const text = readFileSync(join(root, "site/content/docs", page), "utf8");
  const found = sectionsOf(text, page).find((section) => section.feature === key);
  if (found === undefined) throw new Error(`${page} has no ${key} heading`);
  return found;
}

test("the real policies.table section with a fence that only holds the word table fails", () => {
  const section = realSection("schema/policies.mdx", "policies.table");
  expect(sectionProblems(section)).toEqual([]);
  const fence = otherPageFence("schema/policies.mdx", ["policies"]);
  const problems = sectionProblems({ ...section, fences: [fence] });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("has no fence that shows policies");
});

test("the real comment.table section with a fence that only holds the word table fails", () => {
  const section = realSection("schema/comments.mdx", "comment.table");
  expect(sectionProblems(section)).toEqual([]);
  const fence = otherPageFence("schema/comments.mdx", ["comment"]);
  const problems = sectionProblems({ ...section, fences: [fence] });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("has no fence that shows table and comment");
});

test("an anchor is found in at most 15% of all the handbook's fences", () => {
  const over = anchorShares(handbookSections(root)).filter(
    (entry) => entry.share > MAX_ANCHOR_SHARE,
  );
  expect(
    over.map((entry) => `${entry.key} is in ${(entry.share * 100).toFixed(1)}% of the fences`),
  ).toEqual([]);
});

test("a one-word anchor that half the fences hold fails the share limit and names the key", () => {
  const wide: Section = {
    ...partialSection(),
    feature: "x.table",
    title: "Wide",
    fences: ["table", "create table notes", "plain", "other"],
  };
  const problems = anchorShareProblems([wide]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain("x.table");
  expect(problems[0]).toContain("50.0%");
});
