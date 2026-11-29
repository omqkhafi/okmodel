/**
 * Error text is read by people at the moment something failed, so a sentence
 * that repeats its verb must not reach them.
 *
 * The scan reads the source of every string and template literal under `src/`.
 * It flags two shapes: a clause spliced after a verb (`has ${how}` where `how`
 * holds a clause with its own verb: "has 499 rows have no value"), and two
 * finite verbs side by side in one literal ("is was").
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { repoRoot } from "../scripts/root.js";

const VERB = String.raw`(?:has|have|had|is|are|was|were|does|do)`;

function sources(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sources(path));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) files.push(path);
  }
  return files;
}

/** String and template literal bodies of one file, with where each starts. */
function literals(text: string): { readonly body: string; readonly line: number }[] {
  const found: { body: string; line: number }[] = [];
  const pattern = /`((?:\\.|\$\{[^}]*\}|[^`\\])*)`|"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'/g;
  for (const match of text.matchAll(pattern)) {
    const body = match[1] ?? match[2] ?? match[3] ?? "";
    found.push({ body, line: text.slice(0, match.index).split("\n").length });
  }
  return found;
}

/** Literal text after an interpolation such as `has ${how}`, resolved from `const how = "...";`. */
function splicedClauses(text: string): { readonly line: number; readonly clause: string }[] {
  const hits: { line: number; clause: string }[] = [];
  for (const match of text.matchAll(new RegExp(String.raw`\b${VERB}\s+\$\{(\w+)\}`, "g"))) {
    const name = match[1] ?? "";
    const definition = new RegExp(String.raw`const\s+${name}\s*=\s*([^;]{0,400});`).exec(text);
    const initializer = definition?.[1] ?? "";
    const strings = [...initializer.matchAll(/`((?:\\.|[^`\\])*)`|"((?:\\.|[^"\\])*)"/g)];
    for (const quoted of strings) {
      const body = (quoted[1] ?? quoted[2] ?? "").replace(/\$\{[^}]*\}/g, " ");
      if (new RegExp(String.raw`\b${VERB}\b`).test(body)) {
        hits.push({ line: text.slice(0, match.index).split("\n").length, clause: body });
      }
    }
  }
  return hits;
}

test("no error text splices a clause with its own verb after a verb, or doubles a verb", () => {
  const root = join(repoRoot(), "src");
  const found: string[] = [];
  const doubled = new RegExp(String.raw`\b${VERB}\s+${VERB}\b`, "i");
  for (const file of sources(root)) {
    const text = readFileSync(file, "utf8");
    const place = file.slice(root.length - 3);
    for (const hit of splicedClauses(text)) {
      found.push(`${place}:${String(hit.line)} splices "${hit.clause}" after a verb`);
    }
    for (const { body, line } of literals(text)) {
      const sentence = body.replace(/\$\{[^}]*\}/g, "X");
      if (sentence.length > 20 && doubled.test(sentence)) {
        found.push(`${place}:${String(line)} doubles a verb in "${sentence.slice(0, 80)}"`);
      }
    }
  }
  expect(found).toEqual([]);
});

test("the scan sees the sentence it was written for", () => {
  const source = [
    "const how = `${count} rows have no value`;",
    "const message = `${target} has ${how}.`;",
  ].join("\n");
  expect(splicedClauses(source)).toEqual([{ line: 2, clause: "  rows have no value" }]);
});
