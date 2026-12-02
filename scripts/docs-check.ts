import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import {
  citedDecisionIds,
  codeCitationProblems,
  decisionIdsIn,
  loadDecisionRecords,
  rulesProblems,
  structureProblems,
  writeDecisionIndex,
} from "./decisions.js";
import { handbookProblems } from "./docs-frontmatter.js";
import { poolerSettingProblems } from "./docs-pooler.js";
import { referenceProblems } from "./docs-reference.js";
import { handbookSectionProblems } from "./docs-sections.js";
import { handbookSentenceProblems } from "./docs-sentences.js";
import { hygieneProblems } from "./docs-hygiene.js";
import { docsSupportProblems } from "./docs-support.js";
import { generatePackedDocs, generatedDocsProblems } from "./docs-pack.js";
import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";
import { pageExample } from "../src/tooling/errors/examples.js";
import { errorPageProblems } from "../src/tooling/errors/page.js";
import { ERROR_DOCS } from "../src/tooling/errors/registry.js";

/**
 * Checks relative links, `§` section references, and decision citations under `docsDir`.
 *
 * Decision ids are the files in `<docsDir>/decisions/`: `D###.md` and
 * `<slug>.md`. A citation is `D###` or `decision:<slug>`. Each
 * `docs/errors/<code>.md` must match the registry. Section numbers are the
 * heading numbers across the docs directory (`## 4.2 …` satisfies `§4.2`).
 */
export function checkDocs(docsDir: string): readonly string[] {
  const files = markdownFiles(docsDir);
  if (files.length === 0) {
    return [`docs:check: no markdown files in ${docsDir}`];
  }
  const problems: string[] = [];
  const sections = sectionNumbers(files);
  const defined = definedDecisions(docsDir);
  if (defined === undefined) {
    problems.push("docs:check: missing decisions directory");
  }

  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const prose = blankFences(text);
    problems.push(...linkProblems(docsDir, file, prose));
    problems.push(...sectionProblems(docsDir, file, prose, sections));
    if (defined !== undefined) {
      problems.push(...decisionProblems(docsDir, file, text, defined));
    }
  }
  for (const doc of ERROR_DOCS) {
    problems.push(...errorPageProblems(doc, pageExample(doc.code)));
  }
  return problems;
}

function markdownFiles(dir: string): readonly string[] {
  const files: string[] = [];
  walk(dir, files);
  return files;
}

function walk(dir: string, files: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path, files);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(path);
    }
  }
}

function sectionNumbers(files: readonly string[]): ReadonlySet<string> {
  const numbers = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/^#{1,6}\s+(\d+(?:\.\d+)*)\b/gm)) {
      const number = match[1];
      if (number !== undefined) {
        numbers.add(number);
      }
    }
  }
  return numbers;
}

function definedDecisions(docsDir: string): ReadonlySet<string> | undefined {
  return decisionIdsIn(join(docsDir, "decisions"));
}

function linkProblems(docsDir: string, file: string, prose: string): readonly string[] {
  const problems: string[] = [];
  const where = relative(docsDir, file);
  for (const match of prose.matchAll(LINK)) {
    const raw = match[1];
    if (raw === undefined) {
      continue;
    }
    const url = raw.trim();
    if (url.length === 0 || isExternal(url)) {
      continue;
    }
    const hashAt = url.indexOf("#");
    const pathPart = hashAt === -1 ? url : url.slice(0, hashAt);
    const hash = hashAt === -1 ? "" : url.slice(hashAt + 1);
    const target = pathPart.length === 0 ? file : resolve(dirname(file), decode(pathPart));
    if (!existsSync(target) || !statSync(target).isFile()) {
      problems.push(`${where} links to ${url}, which does not resolve`);
      continue;
    }
    if (hash.length > 0 && !headingSlugs(readFileSync(target, "utf8")).has(decode(hash))) {
      problems.push(`${where} links to ${url}, whose anchor does not resolve`);
    }
  }
  return problems;
}

function sectionProblems(
  docsDir: string,
  file: string,
  prose: string,
  sections: ReadonlySet<string>,
): readonly string[] {
  const problems: string[] = [];
  const where = relative(docsDir, file);
  for (const match of prose.matchAll(/§\s*(\d+(?:\.\d+)*)/g)) {
    const number = match[1];
    if (number !== undefined && !sections.has(number)) {
      problems.push(`${where} references §${number}, which does not resolve`);
    }
  }
  return problems;
}

function decisionProblems(
  docsDir: string,
  file: string,
  text: string,
  defined: ReadonlySet<string>,
): readonly string[] {
  const problems: string[] = [];
  const where = relative(docsDir, file);
  for (const id of citedDecisionIds(text)) {
    if (!defined.has(id)) {
      problems.push(`${where} references ${id}, which has no decision file`);
    }
  }
  return problems;
}

function headingSlugs(text: string): ReadonlySet<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  for (const match of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const title = match[1];
    if (title === undefined) {
      continue;
    }
    const base = slug(title);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${String(seen)}`);
  }
  return slugs;
}

function slug(title: string): string {
  const text = title
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim()
    .toLowerCase();
  return text
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

function blankFences(source: string): string {
  return source.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ""));
}

function isExternal(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//");
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;

if (import.meta.main) {
  const root = repoRoot();
  const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed
      ? (parsed as { version?: unknown }).version
      : undefined;
  if (typeof version !== "string") {
    exitOnProblems(["docs:check: package.json version is not a string"]);
  } else {
    const generated = generatePackedDocs(root);
    if (generated.length > 0) exitOnProblems(generated);
    const loaded = loadDecisionRecords(root);
    writeDecisionIndex(root, loaded.records);
    exitOnProblems([
      ...generatedDocsProblems(root),
      ...checkDocs(join(root, "docs")),
      ...loaded.problems,
      ...structureProblems(loaded.records),
      ...rulesProblems(root, loaded.records),
      ...codeCitationProblems(root, loaded.records),
      ...hygieneProblems(root, version),
      ...docsSupportProblems(root),
      ...handbookProblems(root),
      ...referenceProblems(root),
      ...handbookSentenceProblems(root),
      ...poolerSettingProblems(root),
      ...handbookSectionProblems(root),
    ]);
  }
}
