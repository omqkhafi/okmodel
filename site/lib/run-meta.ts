/**
 * Turns a bare `run` flag into an id the button can load.
 *
 * The remark plugin rewrites the flag before the fence is highlighted.
 * The markdown export still contains the id; `stripRunMarkup` removes it
 * from the twins and the llms files.
 */

import { parseCodeBlockAttributes } from "fumadocs-core/mdx-plugins/codeblock-utils";
import type { Code, Root } from "mdast";

import { hasRunFlag, isCompleteSchema, runExampleId } from "./handbook-fences";

const NAMES = ["title", "tab", "noCopy", "lineNumbers", "run"];

/**
 * Remark plugin. A complete schema fence with a bare `run` flag gains `run="id"`.
 */
export function remarkRunIds(): (tree: Root, file: { path?: string; history?: readonly string[] }) => void {
  return (tree, file) => {
    const page = pagePath(file);
    if (page === undefined) return;
    let index = 0;
    walk(tree, (node) => {
      if (node.lang !== "ts") return;
      const meta = node.meta ?? "";
      if (!hasRunFlag(meta) || !isCompleteSchema(node.value)) return;
      const title = /title="([^"]+)"/.exec(meta)?.[1] ?? "schema.ts";
      const id = runExampleId(page, title, index);
      index += 1;
      const stripped = meta.replace(/[ \t]+run(?=[ \t]|$)/, "").trimEnd();
      node.meta = `${stripped} run="${id}"`;
    });
  };
}

/**
 * Fence info string for the highlighter.
 *
 * Same fields as the Fumadocs default, plus `run="id"` as `data-run`.
 * A bare flag is not copied onto the element.
 *
 * @param meta - Fence info string
 */
export function parseRunMeta(meta: string): Record<string, unknown> {
  const parsed = parseCodeBlockAttributes(meta, NAMES);
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.attributes)) {
    if (key === "noCopy") {
      data.allowCopy = "false";
      continue;
    }
    if (key === "lineNumbers") {
      data["data-line-numbers"] = true;
      if (typeof value === "number") data["data-line-numbers-start"] = value;
      continue;
    }
    if (key === "run") {
      if (typeof value === "string" && value.length > 0) data["data-run"] = value;
      continue;
    }
    data[key] = value;
  }
  data.__raw = parsed.rest;
  return data;
}

/**
 * Page path under `content/docs`.
 *
 * @param file - Remark file
 */
function pagePath(file: { path?: string; history?: readonly string[] }): string | undefined {
  const raw = file.path ?? file.history?.[0];
  if (raw === undefined || raw.length === 0) return undefined;
  const norm = raw.replace(/\\/g, "/");
  const mark = "content/docs/";
  const at = norm.lastIndexOf(mark);
  if (at >= 0) return norm.slice(at + mark.length);
  return norm.endsWith(".mdx") ? norm : undefined;
}

/**
 * Visits every code node.
 *
 * @param node - Markdown tree
 * @param visit - Called for each code node
 */
function walk(node: unknown, visit: (code: Code) => void): void {
  if (typeof node !== "object" || node === null || !("type" in node)) return;
  if (node.type === "code") {
    visit(node as Code);
    return;
  }
  if (!("children" in node) || !Array.isArray(node.children)) return;
  for (const child of node.children) walk(child, visit);
}
