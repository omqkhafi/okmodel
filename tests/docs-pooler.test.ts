/**
 * The pooler-setting lint: a docs sentence that names a pooler setting cites a test that sets it.
 *
 * The negative proofs run on the real "Transaction poolers" callout of the several catalogs page,
 * edited in memory. A lint that can only fail on made-up text would pass all of them.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  POOLER_PROOFS,
  POOLER_SETTINGS,
  poolerFindings,
  poolerSentenceProblems,
  poolerSentences,
  poolerSettingProblems,
  poolerTableProblems,
} from "../scripts/docs-pooler.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
const PAGE = "site/content/docs/schema/several-catalogs.mdx";

function page(): string {
  return readFileSync(join(root, PAGE), "utf8");
}

test("the repository passes the lint", () => {
  expect(poolerSettingProblems(root)).toEqual([]);
});

test("the real callout names three settings and each sentence cites a proof", () => {
  const found = poolerSentences(PAGE, page());
  const named = new Set(found.flatMap((entry) => entry.settings));
  expect(named).toEqual(
    new Set(["track_extra_parameters", "ignore_startup_parameters", "connect_query"]),
  );
  for (const entry of found) expect(entry.cited.length).toBeGreaterThan(0);
});

test("(a) the callout with its proof comments removed fails for every sentence", () => {
  const stripped = page().replace(/\s*\{\/\*\s*proof:[^*]*\*\/\}/g, "");
  const found = poolerSentences(PAGE, stripped);
  expect(found.length).toBeGreaterThan(0);
  const problems = poolerSentenceProblems(found);
  expect(problems).toHaveLength(found.reduce((sum, entry) => sum + entry.settings.length, 0));
  expect(problems[0]).toContain("cites no test that sets it");
});

test("(b) a proof that names a test which does not set the setting fails", () => {
  const wrong = page().replaceAll(
    "tests/pooler-search-path-pg.test.ts",
    "tests/rls-tenancy-pg.test.ts",
  );
  const problems = poolerSentenceProblems(poolerSentences(PAGE, wrong)).filter(
    (line) => line.includes("ignore_startup_parameters") || line.includes("connect_query"),
  );
  expect(problems.length).toBeGreaterThan(0);
});

test("(c) a table row whose file does not set the setting fails", () => {
  const broken = { ...POOLER_PROOFS, connect_query: ["tests/pooler-namespace-pg.test.ts"] };
  // The namespace test sets track_extra_parameters and not connect_query.
  expect(poolerTableProblems(root, broken)).toEqual([
    "docs-pooler: tests/pooler-namespace-pg.test.ts is listed for connect_query and does not set it",
  ]);
  const missing = { ...POOLER_PROOFS, pool_mode: ["tests/no-such-file.test.ts"] };
  expect(poolerTableProblems(root, missing)[0]).toContain("does not exist");
});

test("a setting with no test cannot be named as a setting", () => {
  const found = poolerSentences(
    "x.mdx",
    "Raise `max_prepared_statements` for a busy pool. {/* proof: tests/pooler-service-pg.test.ts */}",
  );
  const untested = { ...POOLER_PROOFS, max_prepared_statements: [] };
  expect(poolerSentenceProblems(found, untested)[0]).toContain("no test in the repository sets it");
});

test("a comment belongs to the sentence before it, and a heading is not a sentence", () => {
  const text = [
    "## About pool_mode",
    "",
    "Use `pool_mode = transaction`. {/* proof: scripts/pooler-proof.ts */} Then `connect_query` runs.",
  ].join("\n");
  const found = poolerSentences("x.mdx", text);
  expect(found.map((entry) => entry.settings)).toEqual([["pool_mode"], ["connect_query"]]);
  expect(found[0]?.cited).toEqual(["scripts/pooler-proof.ts"]);
  expect(found[1]?.cited).toEqual([]);
});

test("every setting has a table entry and the findings cover the callout", () => {
  expect(Object.keys(POOLER_PROOFS).sort()).toEqual([...POOLER_SETTINGS].sort());
  expect(poolerFindings(root).some((entry) => entry.path === PAGE)).toBe(true);
});
