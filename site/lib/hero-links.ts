/**
 * The link gate. Every hero scenario links to a handbook section and names an
 * anchor: an identifier the shown program uses. The gate is that the linked
 * section has a code fence that contains the anchor, so a reader who follows
 * the link finds the program they just saw, not only a page that is about the
 * same thing.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { siteRoot } from "./repo";

/** The text of a handbook page, without its front matter. */
function pageText(path: string): string | undefined {
  const base = join(siteRoot(), "content/docs", path.replace(/^\/docs\/?/, ""));
  for (const file of [`${base}.mdx`, join(base, "index.mdx")]) {
    if (!existsSync(file)) continue;
    return readFileSync(file, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  }
  return undefined;
}

/**
 * The anchor id a heading gets: lower case, punctuation dropped, spaces to
 * hyphens. A `[feature="…"]` suffix is not part of the text.
 *
 * @param text - Heading text
 */
export function headingSlug(text: string): string {
  return text
    .replace(/\s*\[(?:feature|engines)="[^"]*"(?:\s+(?:feature|engines)="[^"]*")*\]\s*$/, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\- _]/gu, "")
    .replaceAll(" ", "-");
}

/** One line of a page, and whether it sits inside a code fence. */
function scanLines(text: string): Array<{ readonly line: string; readonly fenced: boolean }> {
  const out: Array<{ line: string; fenced: boolean }> = [];
  let marker: string | null = null;
  for (const line of text.split("\n")) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker === null) {
      if (fence !== null) marker = fence[1]![0]!.repeat(fence[1]!.length);
      out.push({ line, fenced: fence !== null });
    } else {
      out.push({ line, fenced: true });
      if (fence !== null && fence[1]!.startsWith(marker)) marker = null;
    }
  }
  return out;
}

/**
 * The markdown of the section an `href` points at: the heading with that id,
 * down to the next heading of the same or a higher level. An `href` with no
 * hash is the whole page. Undefined when the page or the heading is missing.
 *
 * @param href - Handbook link, such as `/docs/reference/cli/check#check`
 */
export function handbookSection(href: string): string | undefined {
  const [path = "", hash] = href.split("#");
  const text = pageText(path);
  if (text === undefined) return undefined;
  if (hash === undefined) return text;
  const lines = scanLines(text);
  const seen = new Map<string, number>();
  let start = -1;
  let level = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const { line, fenced } = lines[index]!;
    const heading = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading === null) continue;
    if (start >= 0) {
      if (heading[1]!.length <= level) return lines.slice(start, index).map((item) => item.line).join("\n");
      continue;
    }
    const slug = headingSlug(heading[2]!);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    if ((count === 0 ? slug : `${slug}-${count}`) === hash) {
      start = index;
      level = heading[1]!.length;
    }
  }
  return start < 0 ? undefined : lines.slice(start).map((item) => item.line).join("\n");
}

/**
 * Bodies of the code fences in a piece of markdown, in order.
 *
 * @param markdown - A page or a section
 */
export function codeFences(markdown: string): string[] {
  const bodies: string[] = [];
  let current: string[] | null = null;
  for (const { line, fenced } of scanLines(markdown)) {
    const edge = /^\s*(`{3,}|~{3,})/.test(line);
    if (fenced && edge && current === null) {
      current = [];
    } else if (fenced && edge && current !== null) {
      bodies.push(current.join("\n"));
      current = null;
    } else if (current !== null) {
      current.push(line);
    }
  }
  return bodies;
}

/**
 * Whether a section shows the anchor in a code fence. Prose that names the
 * anchor does not count.
 *
 * @param markdown - A handbook section
 * @param anchor - Identifier the shown program uses
 */
export function fenceShows(markdown: string, anchor: string): boolean {
  return codeFences(markdown).some((body) => body.includes(anchor));
}
