/**
 * Run markup stays out of pages that did not opt in, and out of the
 * markdown twins and the llms files.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Code, Root } from "mdast";
import { NextRequest } from "next/server";

import { DocsPre, getMDXComponents } from "../components/mdx";
import { proxy } from "../proxy";
import { agentFiles } from "./agent-docs";
import { hasRunFlag } from "./handbook-fences";
import { getPageSourceMarkdown } from "./page-markdown";
import { parseRunMeta, remarkRunIds } from "./run-meta";
import { RUN_BUTTON_LABEL } from "./run-protocol";
import { repoRoot } from "./repo";
import { source } from "./source";

test("parseRunMeta copies the id and ignores a bare flag", () => {
  const named = parseRunMeta('title="schema.ts" run="schema-the-schema-schema-ts-0"');
  expect(named.title).toBe("schema.ts");
  expect(named["data-run"]).toBe("schema-the-schema-schema-ts-0");
  expect(String(named.__raw).trim()).toBe("");
  const bare = parseRunMeta('title="run.ts" run');
  expect(bare.title).toBe("run.ts");
  expect(bare["data-run"]).toBeUndefined();
  expect(String(bare.__raw)).not.toContain("run=");
});

test("remark assigns the example id", () => {
  const code: Code = {
    type: "code",
    lang: "ts",
    meta: 'title="schema.ts" run',
    value: 'import { schema } from "okmodel/pg";\nexport default schema({ tables: [] });\n',
  };
  const tree: Root = { type: "root", children: [code] };
  remarkRunIds()(tree, { path: "/repo/site/content/docs/schema/the-schema.mdx" });
  expect(code.meta).toBe('title="schema.ts" run="schema-the-schema-schema-ts-0"');
});

test("a fence without the flag renders no Run button", () => {
  const html = renderToStaticMarkup(createElement(DocsPre, null, "const value = 1;\n"));
  expect(html).not.toContain(RUN_BUTTON_LABEL);
  expect(html).not.toContain("docs-run");
  expect(html).not.toContain("data-run");
});

test("a page without a run flag has no Run code in its HTML", () => {
  const html = pageHtml(["start"]);
  expect(html).not.toContain(RUN_BUTTON_LABEL);
  expect(html).not.toContain("/docs-run/");
  expect(html).not.toContain("data-run");
  const tables = pageHtml(["schema", "tables"]);
  expect(tables).not.toContain(RUN_BUTTON_LABEL);
  expect(tables).not.toContain("data-run");
  const marked = pageHtml(["schema", "the-schema"]);
  expect(marked).not.toContain(RUN_BUTTON_LABEL);
  expect(marked).not.toContain("data-run");
  expect(marked).not.toContain("/docs-run/");
});

test("the markdown twin and the llms files have no Run markup", async () => {
  const raw = readFileSync(join(repoRoot(), "site/content/docs/schema/the-schema.mdx"), "utf8");
  expect(raw).toContain('title="declaration.ts" run');
  for (const slug of [
    ["start"],
    ["schema", "tables"],
    ["schema", "the-schema"],
    ["schema", "validation"],
  ]) {
    const page = source.getPage(slug);
    if (page === undefined) throw new Error(slug.join("/"));
    const markdown = await getPageSourceMarkdown(page);
    expect(fenceHasRun(markdown), page.url).toBe(false);
  }
  for (const file of agentFiles()) {
    expect(fenceHasRun(file.body), file.name).toBe(false);
  }
});

/**
 * Static HTML of one handbook page.
 *
 * @param slug - Page slug
 */
function pageHtml(slug: string[]): string {
  const page = source.getPage(slug);
  if (page === undefined) throw new Error(slug.join("/"));
  return renderToStaticMarkup(createElement(page.data.body, { components: getMDXComponents() }) as ReactElement);
}

/**
 * Whether any opening fence still carries the Run flag or its id.
 *
 * @param markdown - Twin or llms body
 */
test("the proxy lets a Run asset through", () => {
  const response = proxy(new NextRequest("http://localhost/docs-run/worker.js"));
  expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  expect(response.status).toBe(200);
});

function fenceHasRun(markdown: string): boolean {
  let open = false;
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("```")) continue;
    const closing = open;
    open = !open;
    if (closing) continue;
    if (line.includes('run="') || hasRunFlag(line)) return true;
  }
  return false;
}
