/**
 * Every handbook markdown twin points at /llms.txt and holds the whole page.
 */

import { expect, test } from "bun:test";

import { getPageSourceMarkdown } from "./page-markdown";
import { MARKDOWN_TWIN_INDEX_LINE, source, withMarkdownTwinIndex } from "./source";

test("withMarkdownTwinIndex adds the pointer when missing", () => {
  expect(withMarkdownTwinIndex("# Title\n\nBody.\n")).toBe(
    `# Title\n\nBody.\n\n${MARKDOWN_TWIN_INDEX_LINE}\n`,
  );
  expect(withMarkdownTwinIndex(`# Title\n\nSee [/llms.txt](/llms.txt).\n`)).toContain("/llms.txt");
  expect(withMarkdownTwinIndex(`# Title\n\nSee [/llms.txt](/llms.txt).\n`)).not.toContain(
    `${MARKDOWN_TWIN_INDEX_LINE}\n\n${MARKDOWN_TWIN_INDEX_LINE}`,
  );
});

test("every public page twin names llms.txt", async () => {
  const pages = source.getPages();
  expect(pages.length).toBeGreaterThan(0);
  for (const page of pages) {
    const markdown = await getPageSourceMarkdown(page);
    expect(markdown.includes("/llms.txt"), page.url).toBe(true);
  }
});

test("every page twin has the h2 and h3 headings of its page, in order", async () => {
  let compared = 0;
  for (const page of source.getPages()) {
    const html = page.data.toc
      .filter((item) => item.depth === 2 || item.depth === 3)
      .map((item) => `${"#".repeat(item.depth)} ${item.url}`);
    expect(twinHeadings(await getPageSourceMarkdown(page)), page.url).toEqual(html);
    compared += html.length;
  }
  expect(compared).toBeGreaterThan(500);
});

/**
 * `## #anchor` for each h2 and h3 of a twin. A fenced line is code. A heading
 * inside a component, such as a step, is indented.
 *
 * @param markdown - Twin body
 */
function twinHeadings(markdown: string): string[] {
  const headings: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark !== undefined) {
      if (fence === undefined) fence = mark;
      else if (mark.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const heading = /^\s*(#{2,3}) .*\[(#[^\]]+)\]$/.exec(line);
    if (heading !== null) headings.push(`${heading[1]} ${heading[2]}`);
    else if (/^\s*#{2,3} /.test(line)) headings.push(line);
  }
  return headings;
}
