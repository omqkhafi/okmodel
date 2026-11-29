/**
 * Every flag in the CLI definition appears in the handbook CLI pages.
 * Flag tables stay hand-written; this test catches a missing row.
 */

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { cliDocumentationProblems } from "../../scripts/docs-reference.js";
import { siteRoot } from "./repo";

function cliPagesText(): string {
  const dir = join(siteRoot(), "content/docs/reference/cli");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".mdx"))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
}

test("every CLI flag and command id appears in the CLI handbook pages", () => {
  expect(cliDocumentationProblems(cliPagesText())).toEqual([]);
});
