/**
 * Reference completeness: public exports, error-page twins, and CLI flags.
 *
 * The export index is generated into `reference/package-exports.mdx`.
 * The per-code markdown pages stay on `errorPageProblems` inside `docs:check`.
 * This gate asserts the committed twins: the fix module and the code index.
 * CLI pages stay hand-written; this check names a flag or command they omit.
 */

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { COMMANDS, GLOBAL_FLAGS } from "../src/tooling/cli/spec.js";
import { API_ENTRIES, classifyEntry, readEntry } from "./api-surface.js";
import { repoRoot } from "./root.js";

/** Marker before the generated export index. */
export const EXPORT_INDEX_BEGIN = "{/* BEGIN:export-index */}";

/** Marker after the generated export index. */
export const EXPORT_INDEX_END = "{/* END:export-index */}";

/** One public export the Reference must name. */
export type PublicExport = {
  readonly subpath: string;
  readonly name: string;
};

/**
 * Public exports of every package entry, in entry order.
 *
 * Internal exports are omitted. Experimental exports are public.
 *
 * @param root - Repository root
 * @returns Names a Reference page must contain
 */
export function publicExports(root: string = repoRoot()): readonly PublicExport[] {
  const found: PublicExport[] = [];
  for (const entry of API_ENTRIES) {
    const source = readEntry(join(root, entry.file));
    for (const item of classifyEntry(source, entry.subpath)) {
      if (item.kind === "internal") continue;
      found.push({ subpath: entry.subpath, name: item.name });
    }
  }
  return found;
}

/**
 * Markdown body of the export index, without the markers.
 *
 * @param root - Repository root
 * @returns Stable markdown
 */
export function renderExportIndex(root: string = repoRoot()): string {
  const groups = new Map<string, string[]>();
  for (const item of publicExports(root)) {
    const names = groups.get(item.subpath) ?? [];
    names.push(item.name);
    groups.set(item.subpath, names);
  }
  const sections = [...groups.entries()].map(([subpath, names]) => {
    return `### \`${subpath}\`\n\n${wrapNames(names)}`;
  });
  return [
    "## Export index",
    "",
    "Each name is a public export of that `package.json` entry.",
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
 * Public exports whose names do not appear in the Reference text.
 *
 * @param referenceText - Joined Reference pages
 * @param exports - Names to require. A test passes a fake name here
 * @returns Problem lines, each naming the subpath and the export
 */
export function undocumentedExports(
  referenceText: string,
  exports: readonly PublicExport[],
): readonly string[] {
  return exports.flatMap((item) => {
    const pattern = new RegExp(`\\b${escapeRegExp(item.name)}\\b`);
    if (pattern.test(referenceText)) return [];
    return [`docs-reference: ${item.subpath} does not document ${item.name}`];
  });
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
    const seen = flagSpellings(flag.name, flag.short).some((spelling) => text.includes(spelling));
    if (!seen) missing.push(`docs-reference: CLI pages do not document global --${flag.name}`);
  }
  for (const command of COMMANDS) {
    const words = command.words.join(" ");
    if (!text.includes(words) && !text.includes(command.id)) {
      missing.push(`docs-reference: CLI pages do not document ${command.id}`);
    }
    for (const flag of command.flags) {
      const seen = flagSpellings(flag.name, flag.short).some((spelling) => text.includes(spelling));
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
  const index = renderExportIndex(root);
  if (page !== withExportIndex(page, index)) {
    problems.push("docs-reference: reference/package-exports.mdx export index is stale");
  }
  const reference = handbookText(join(root, "site/content/docs/reference"));
  problems.push(...undocumentedExports(reference, publicExports(root)));
  problems.push(...committedErrorTwinProblems(root));
  const cli = handbookText(join(root, "site/content/docs/reference/cli"));
  problems.push(...cliDocumentationProblems(cli));
  return problems;
}

/**
 * Wraps backticked names onto lines of at most 100 characters.
 *
 * @param names - Export names in one subpath
 * @returns Markdown lines
 */
function wrapNames(names: readonly string[]): string {
  const lines: string[] = [];
  let line = "";
  for (const name of names) {
    const token = `\`${name}\``;
    if (line.length === 0) line = token;
    else if (line.length + 1 + token.length > 100) {
      lines.push(line);
      line = token;
    } else line = `${line} ${token}`;
  }
  if (line.length > 0) lines.push(line);
  return lines.join("\n");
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
 * @param dir - Directory of pages
 * @returns Joined source
 */
function handbookText(dir: string): string {
  const parts: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (name.endsWith(".mdx")) parts.push(readFileSync(path, "utf8"));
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
 * Escapes a name for a word-boundary regular expression.
 *
 * @param value - Export name
 * @returns A literal pattern
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
