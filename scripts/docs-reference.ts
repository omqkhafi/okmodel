/**
 * Reference completeness: public exports, error-page twins, and CLI flags.
 *
 * The export index is generated into `reference/package-exports.mdx`.
 * A public export passes when its definition has a one-sentence TSDoc summary
 * or a handwritten handbook page names it. The generated index is not
 * handwritten text. The per-code markdown pages stay on `errorPageProblems`
 * inside `docs:check`. CLI pages stay hand-written.
 */

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { COMMANDS, GLOBAL_FLAGS } from "../src/tooling/cli/spec.js";
import { API_ENTRIES, classifyEntry, readEntry, type ApiKind } from "./api-surface.js";
import { isOneSentence } from "./docs-frontmatter.js";
import { repoRoot } from "./root.js";

/** Marker before the generated export index. */
export const EXPORT_INDEX_BEGIN = "{/* BEGIN:export-index */}";

/** Marker after the generated export index. */
export const EXPORT_INDEX_END = "{/* END:export-index */}";

/** How the index describes one public export. */
export type ExportRecord = {
  readonly subpath: string;
  readonly name: string;
  readonly kind: Exclude<ApiKind, "internal">;
  /** First sentence of the TSDoc on the definition. Absent when there is none. */
  readonly summary?: string;
  /** Handbook path of the first handwritten page that names it, when there is no summary. */
  readonly page?: string;
};

/**
 * Documentation found for every public export.
 *
 * A summary is the TSDoc sentence. A page is the handwritten mention used
 * when that sentence is missing.
 *
 * @param root - Repository root
 * @returns One record per public export
 */
export function exportRecords(root: string = repoRoot()): readonly ExportRecord[] {
  const cache = new Map<string, string>();
  const pages = handbookPages(root);
  const records: ExportRecord[] = [];
  for (const entry of API_ENTRIES) {
    const source = readEntry(join(root, entry.file));
    for (const item of classifyEntry(source, entry.subpath)) {
      if (item.kind === "internal") continue;
      const summary = summaryFor(join(root, entry.file), item.name, cache);
      const page = summary === undefined ? firstMention(pages, item.name) : undefined;
      records.push({
        subpath: entry.subpath,
        name: item.name,
        kind: item.kind,
        ...(summary === undefined ? {} : { summary }),
        ...(page === undefined ? {} : { page }),
      });
    }
  }
  return records;
}

/**
 * Markdown body of the export index, without the markers.
 *
 * An export with a TSDoc summary prints `name: summary` and its stability.
 * An export named only in handwritten text links to that page.
 *
 * @param records - Public exports. Defaults to the repository
 * @returns Stable markdown
 */
export function renderExportIndex(records: readonly ExportRecord[] = exportRecords()): string {
  const groups = new Map<string, ExportRecord[]>();
  for (const item of records) {
    if (item.summary === undefined && item.page === undefined) continue;
    const list = groups.get(item.subpath) ?? [];
    list.push(item);
    groups.set(item.subpath, list);
  }
  const sections = [...groups.entries()].map(([subpath, items]) => {
    return `### \`${subpath}\`\n\n${items.map(indexLine).join("\n")}`;
  });
  return [
    "## Export index",
    "",
    "Each line is one public export of that `package.json` entry.",
    "A summary is the first sentence of its TSDoc, with its stability.",
    "A link is the first handbook page, in path order, whose own text names the export.",
    "",
    sections.join("\n\n"),
  ].join("\n");
}

/**
 * Replaces the export index, or appends one when the markers are missing.
 *
 * @param source - `package-exports.mdx`
 * @param body - Index body from {@link renderExportIndex}
 * @returns The page with the index installed
 */
export function withExportIndex(source: string, body: string): string {
  const start = source.indexOf(EXPORT_INDEX_BEGIN);
  const end = source.indexOf(EXPORT_INDEX_END);
  const block = `${EXPORT_INDEX_BEGIN}\n${body.trim()}\n${EXPORT_INDEX_END}\n`;
  if (start < 0 || end < 0 || end < start) return `${source.trimEnd()}\n\n${block}`;
  return `${source.slice(0, start)}${block}${source.slice(end + EXPORT_INDEX_END.length).replace(/^\n/, "")}`;
}

/**
 * Public exports with neither a TSDoc summary nor a handwritten mention.
 *
 * @param records - Records from {@link exportRecords}, or a test's scratch records
 * @returns Problem lines, each naming the subpath and the export
 */
export function exportGaps(records: readonly ExportRecord[]): readonly string[] {
  return records.flatMap((item) => {
    if (item.summary !== undefined || item.page !== undefined) return [];
    return [`docs-reference: ${item.subpath} does not document ${item.name}`];
  });
}

/** A decision number, a section mark, or the words "spec section". */
const INTERNAL_SUMMARY = /\bD\d{2,3}\b|§|spec section/;

/**
 * Public summaries whose first sentence cites an internal reference.
 *
 * The first sentence says what the export is. A decision number or a spec
 * section belongs in a later sentence.
 *
 * @param records - Public exports
 * @returns Problem lines, each naming the subpath and the export
 */
export function summaryCitationProblems(records: readonly ExportRecord[]): readonly string[] {
  return records.flatMap((item) => {
    if (item.summary === undefined || !INTERNAL_SUMMARY.test(item.summary)) return [];
    return [`docs-reference: ${item.subpath} ${item.name} summary cites an internal reference`];
  });
}

/**
 * Whether a flag spelling occurs as its own token.
 *
 * A short flag does not match inside a longer flag or another word.
 * `--verbose` does not document `-v`, and `-check` does not document `-c`.
 *
 * @param text - Handbook text
 * @param spelling - Flag text, including its dashes
 * @returns True when the spelling is its own token
 */
export function spellingSeen(text: string, spelling: string): boolean {
  const pattern = new RegExp(`(?<![\\w-])${escapeRegExp(spelling)}(?![\\w-])`);
  return pattern.test(text);
}

/**
 * CLI flags and command ids missing from the CLI handbook pages.
 *
 * @param text - Joined `reference/cli` pages
 * @returns Problem lines, each naming the flag or the command id
 */
export function cliDocumentationProblems(text: string): readonly string[] {
  const missing: string[] = [];
  for (const flag of GLOBAL_FLAGS) {
    const seen = flagSpellings(flag.name, flag.short).some((spelling) =>
      spellingSeen(text, spelling),
    );
    if (!seen) missing.push(`docs-reference: CLI pages do not document global --${flag.name}`);
  }
  for (const command of COMMANDS) {
    const words = command.words.join(" ");
    if (!text.includes(words) && !text.includes(command.id)) {
      missing.push(`docs-reference: CLI pages do not document ${command.id}`);
    }
    for (const flag of command.flags) {
      const seen = flagSpellings(flag.name, flag.short).some((spelling) =>
        spellingSeen(text, spelling),
      );
      if (!seen) {
        missing.push(`docs-reference: CLI pages do not document ${command.id} --${flag.name}`);
      }
    }
  }
  return missing;
}

/**
 * Reference gates: the export index, error twins, and CLI documentation.
 *
 * @param root - Repository root
 * @returns Problem lines. Empty when Reference is complete
 */
export function referenceProblems(root: string = repoRoot()): readonly string[] {
  const problems: string[] = [];
  const pagePath = join(root, "site/content/docs/reference/package-exports.mdx");
  const page = readFileSync(pagePath, "utf8");
  const records = exportRecords(root);
  const index = renderExportIndex(records);
  if (page !== withExportIndex(page, index)) {
    problems.push("docs-reference: reference/package-exports.mdx export index is stale");
  }
  problems.push(...exportGaps(records));
  problems.push(...summaryCitationProblems(records));
  problems.push(...committedErrorTwinProblems(root));
  const cli = handbookText(join(root, "site/content/docs/reference/cli"));
  problems.push(...cliDocumentationProblems(cli));
  return problems;
}

/**
 * Drops the generated export index from one page.
 *
 * @param text - Handbook source
 * @returns The source the gate may search
 */
export function withoutExportIndex(text: string): string {
  const start = text.indexOf(EXPORT_INDEX_BEGIN);
  const end = text.indexOf(EXPORT_INDEX_END);
  if (start < 0 || end < start) return text;
  return `${text.slice(0, start)}${text.slice(end + EXPORT_INDEX_END.length)}`;
}

type Binding = { readonly file: string; readonly local: string };

type HandbookPage = { readonly path: string; readonly text: string };

function indexLine(item: ExportRecord): string {
  const label = `\`${item.name}\` (${item.kind})`;
  if (item.summary !== undefined) return `- ${label}: ${plainSummary(item.summary)}`;
  const path = item.page ?? "";
  const slug = path.replace(/\.mdx$/, "").replace(/\/index$/, "");
  const href = slug.length === 0 ? "/docs" : `/docs/${slug}`;
  return `- ${label}: [${slug}](${href})`;
}

function plainSummary(summary: string): string {
  return summary.replace(/\{@link\s+([^}|]+)(?:\|[^}]*)?\}/g, (_match, name: string) =>
    name.trim(),
  );
}

function handbookPages(root: string): readonly HandbookPage[] {
  const dir = join(root, "site/content/docs");
  const pages: HandbookPage[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (!name.endsWith(".mdx")) continue;
      pages.push({
        path: path.slice(dir.length + 1),
        text: withoutExportIndex(readFileSync(path, "utf8")),
      });
    }
  };
  walk(dir);
  pages.sort((left, right) => left.path.localeCompare(right.path));
  return pages;
}

function firstMention(pages: readonly HandbookPage[], name: string): string | undefined {
  const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`);
  return pages.find((page) => pattern.test(page.text))?.path;
}

function summaryFor(file: string, name: string, cache: Map<string, string>): string | undefined {
  const binding = bindingFor(file, name, cache, new Set());
  if (binding === undefined) return undefined;
  const source = load(binding.file, cache);
  const direct = new RegExp(
    `export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|var|interface|type|enum)\\s+${binding.local}\\b`,
  );
  const found = direct.exec(source);
  if (found !== null) return tsdocBefore(source, found.index);
  const star = new RegExp(`export\\s+\\*\\s+as\\s+${binding.local}\\b`);
  const starred = star.exec(source);
  if (starred !== null) return tsdocBefore(source, starred.index);
  return undefined;
}

function bindingFor(
  file: string,
  name: string,
  cache: Map<string, string>,
  seen: Set<string>,
): Binding | undefined {
  const key = `${file}#${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const source = load(file, cache);
  const fromRe = /export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(fromRe)) {
    for (const item of exportList(match[1] ?? "")) {
      if (item.publicName !== name) continue;
      const next = resolveModule(file, match[2] ?? "");
      if (next === undefined) return { file, local: name };
      return bindingFor(next, item.local, cache, seen) ?? { file: next, local: item.local };
    }
  }
  if (new RegExp(`export\\s+\\*\\s+as\\s+${name}\\s+from\\s+["'][^"']+["']`).test(source)) {
    return { file, local: name };
  }
  if (declares(source, name)) return { file, local: name };
  const localRe = /export\s+(?:type\s+)?\{([^}]+)\}(?!\s+from)/g;
  for (const match of source.matchAll(localRe)) {
    for (const item of exportList(match[1] ?? "")) {
      if (item.publicName !== name) continue;
      if (item.local !== name) return bindingFor(file, item.local, cache, seen);
      const imported = importedBinding(source, file, name);
      if (imported === undefined) return { file, local: name };
      return bindingFor(imported.file, imported.local, cache, seen) ?? imported;
    }
  }
  return undefined;
}

function declares(source: string, name: string): boolean {
  return new RegExp(
    `export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|var|interface|type|enum)\\s+${name}\\b`,
  ).test(source);
}

function importedBinding(source: string, file: string, name: string): Binding | undefined {
  const importRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(importRe)) {
    for (const item of exportList(match[1] ?? "")) {
      if (item.publicName !== name) continue;
      const next = resolveModule(file, match[2] ?? "");
      if (next === undefined) return undefined;
      return { file: next, local: item.local };
    }
  }
  return undefined;
}

function exportList(body: string): { local: string; publicName: string }[] {
  const found: { local: string; publicName: string }[] = [];
  for (const part of body.split(",")) {
    const cleaned = part.replace(/\btype\b/g, "").trim();
    if (cleaned.length === 0) continue;
    const sides = cleaned.split(/\s+as\s+/);
    const local = sides[0]?.trim();
    const publicName = (sides[1] ?? sides[0])?.trim();
    if (local === undefined || publicName === undefined || publicName.length === 0) continue;
    found.push({ local, publicName });
  }
  return found;
}

function resolveModule(fromFile: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  const stem = base.replace(/\.js$/, "");
  const candidates = [stem + ".ts", stem + ".tsx", join(stem, "index.ts"), base];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // The next candidate is the file.
    }
  }
  return undefined;
}

function load(file: string, cache: Map<string, string>): string {
  const hit = cache.get(file);
  if (hit !== undefined) return hit;
  const text = readFileSync(file, "utf8");
  cache.set(file, text);
  return text;
}

function tsdocBefore(source: string, index: number): string | undefined {
  let before = source.slice(0, index).trimEnd();
  before = before.replace(/(?:\n|^)\s*\/\/[^\n]*$/g, "").trimEnd();
  if (!before.endsWith("*/")) return undefined;
  const start = before.lastIndexOf("/**");
  if (start < 0) return undefined;
  const block = before.slice(start);
  if (!block.endsWith("*/") || block.slice(3, -2).includes("/**")) return undefined;
  return summaryOf(block);
}

function summaryOf(block: string): string | undefined {
  const inner = block
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, ""))
    .join("\n");
  const paragraph = (inner.split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ").trim();
  if (paragraph.length === 0 || paragraph.startsWith("@")) return undefined;
  const masked = maskTerms(paragraph);
  const end = masked.search(/[.!?]/);
  if (end < 0) return undefined;
  const sentence = paragraph.slice(0, end + 1).trim();
  return isOneSentence(maskTerms(sentence)) ? sentence : undefined;
}

function maskTerms(value: string): string {
  return value
    .replace(/\{@link\s+[^{}]+\}/g, (span) => span.replace(/[.!?]/g, " "))
    .replace(/`[^`]*`/g, (span) => span.replace(/[.!?]/g, " "))
    .replace(/(\d)\.(?=\d)/g, "$1 ");
}

/**
 * Asks the existing error-code module whether the committed twins match.
 *
 * The module lives under `site/`, and the root typecheck does not compile
 * that tree. The functions stay there; this process only reads their answer.
 *
 * @param root - Repository root
 * @returns Problem lines. Empty when the fix module and the code index match
 */
function committedErrorTwinProblems(root: string): readonly string[] {
  const script = [
    'import { readFileSync } from "node:fs";',
    'import { errorCodeIndexMatches, renderErrorFixesModule } from "./site/lib/error-codes.ts";',
    "const problems = [];",
    'const fixes = readFileSync("site/lib/generated/error-fixes.ts", "utf8");',
    "if (fixes !== renderErrorFixesModule()) {",
    '  problems.push("docs-reference: site/lib/generated/error-fixes.ts does not match ERROR_DOCS");',
    "}",
    'const page = readFileSync("site/content/docs/reference/errors.mdx", "utf8");',
    "if (!errorCodeIndexMatches(page)) {",
    '  problems.push("docs-reference: reference/errors.mdx code index does not match ERROR_DOCS");',
    "}",
    'process.stdout.write(problems.join("\\n"));',
  ].join("\n");
  const result = spawnSync("bun", ["-e", script], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    return [`docs-reference: error twin check failed: ${result.stderr.trim()}`];
  }
  const text = result.stdout.trim();
  return text.length === 0 ? [] : text.split("\n");
}

/**
 * Reads every MDX file under a handbook directory.
 *
 * The generated export index is removed before the text is returned.
 *
 * @param dir - Directory of pages
 * @returns Joined source
 */
function handbookText(dir: string): string {
  const parts: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (name.endsWith(".mdx")) parts.push(withoutExportIndex(readFileSync(path, "utf8")));
      else if (!name.includes(".")) walk(path);
    }
  };
  walk(dir);
  return parts.join("\n");
}

/**
 * Long and short spellings of one flag.
 *
 * @param name - Long name, without dashes
 * @param short - One-letter form, when the flag has one
 * @returns Spellings the page may use
 */
function flagSpellings(name: string, short?: string): readonly string[] {
  const long = `--${name}`;
  if (short === undefined) return [long];
  return [long, `-${short}`];
}

/**
 * JSDoc gaps for every name `api-surface` classifies.
 *
 * Each export needs a summary sentence. An `export function` also needs
 * `@param` text for each parameter.
 *
 * @param root - Repository root
 * @returns One line per gap
 */
export function jsdocProblems(root: string = repoRoot()): readonly string[] {
  const cache = new Map<string, string>();
  const problems: string[] = [];
  for (const entry of API_ENTRIES) {
    const file = join(root, entry.file);
    const source = readEntry(file);
    for (const item of classifyEntry(source, entry.subpath)) {
      const binding = bindingFor(file, item.name, cache, new Set());
      const where = `${entry.subpath} ${item.name}`;
      if (binding === undefined) {
        problems.push(`${where}: no definition`);
        continue;
      }
      const text = load(binding.file, cache);
      const direct = new RegExp(
        `export\\s+(?:declare\\s+)?(?:async\\s+)?(function\\*?|class|const|let|var|interface|type|enum)\\s+${binding.local}\\b`,
      );
      const found = direct.exec(text);
      const block = found === null ? undefined : commentBlock(text, found.index);
      const summary = block === undefined ? summaryFor(file, item.name, cache) : summaryOf(block);
      if (summary === undefined) problems.push(`${where}: no summary sentence`);
      if (found?.[1] !== "function" || block === undefined) continue;
      for (const name of parameterNames(text.slice(found.index))) {
        if (!paramText(block, name)) problems.push(`${where}: @param ${name} has no text`);
      }
    }
  }
  return problems;
}

/**
 * The JSDoc block immediately above an export, including the markers.
 *
 * @param source - File text
 * @param index - Index of the export keyword
 * @returns The block, or `undefined` when the export has no JSDoc
 */
function commentBlock(source: string, index: number): string | undefined {
  let before = source.slice(0, index).trimEnd();
  before = before.replace(/(?:\n|^)\s*\/\/[^\n]*$/g, "").trimEnd();
  if (!before.endsWith("*/")) return undefined;
  const start = before.lastIndexOf("/**");
  if (start < 0) return undefined;
  const block = before.slice(start);
  if (!block.endsWith("*/") || block.slice(3, -2).includes("/**")) return undefined;
  return block;
}

/**
 * Parameter names of a function declaration.
 *
 * @param source - Text starting at `export function`
 * @returns Names, without a rest marker
 */
function parameterNames(source: string): readonly string[] {
  const head = /^export\s+(?:declare\s+)?(?:async\s+)?function\*?\s+[A-Za-z0-9_$]+\s*/.exec(source);
  let at = head === null ? 0 : head[0].length;
  if (source[at] === "<") {
    let generic = 0;
    for (; at < source.length; at += 1) {
      if (source[at] === "<") generic += 1;
      else if (source[at] === ">") {
        generic -= 1;
        if (generic === 0) {
          at += 1;
          break;
        }
      }
    }
  }
  const open = source.indexOf("(", at);
  if (open < 0) return [];
  let depth = 0;
  let end = open;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = source.slice(open + 1, end);
  const names: string[] = [];
  let piece = "";
  depth = 0;
  for (const ch of body) {
    if (ch === "(" || ch === "<" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === ">" || ch === "}" || ch === "]") depth -= 1;
    if (ch === "," && depth === 0) {
      const name = paramName(piece);
      if (name !== undefined) names.push(name);
      piece = "";
    } else piece += ch;
  }
  const last = paramName(piece);
  if (last !== undefined) names.push(last);
  return names;
}

/** The name of one parameter, ignoring a type and a default. */
function paramName(piece: string): string | undefined {
  const trimmed = piece.trim().replace(/^\.\.\./, "");
  if (trimmed.length === 0) return undefined;
  const name = trimmed.split(/[:=?]/, 1)[0]?.trim();
  if (name === undefined || name.length === 0 || name === "this") return undefined;
  return name;
}

/**
 * Whether `@param name` is followed by words.
 *
 * @param block - JSDoc block
 * @param name - Parameter name
 * @returns True when the tag has text after the name
 */
function paramText(block: string, name: string): boolean {
  const pattern = new RegExp(`@param\\s+${escapeRegExp(name)}\\b([^\\n]*)`);
  const match = pattern.exec(block);
  if (match === null) return false;
  return (match[1] ?? "").replace(/^[\s\-–:]+/, "").trim().length > 0;
}

/**
 * Escapes a name for a regular expression.
 *
 * @param value - Export or flag text
 * @returns A literal pattern
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
