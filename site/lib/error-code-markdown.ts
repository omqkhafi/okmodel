/**
 * Per-code markdown and the Errors page index.
 *
 * The HTML Errors page keeps its anchors. Its `.md` twin is the whole page with
 * the registry table as an index: one line per code.
 * `GET /docs/reference/errors/<CODE>.md` is only that code.
 * `llms-errors.txt` is not generated. It would repeat this index, and the
 * reference section file already includes the index as the Errors page.
 */

import { ERROR_FIXES } from "./generated/error-fixes";
import { handbookPages, type HandbookPage } from "./handbook-corpus";
import { errorCodeMarkdownUrl, errorCodePageUrl } from "./error-code-path";
import { absoluteDocsUrl, markdownPathForHref } from "./markdown-url";
import { withMarkdownTwinIndex } from "./source";

/** One code's markdown stays under this many characters. */
export const ERROR_CODE_CHAR_LIMIT = 20_000;

/** The Errors index stays under the agent-file limit. */
export const ERROR_INDEX_CHAR_LIMIT = 100_000;

const byCode = new Map(ERROR_FIXES.map((row) => [row.code, row]));

/**
 * Markdown for one code: source line, kind, summary, fix, related pages.
 *
 * @param code - `OKM####`
 * @returns The twin, or `undefined` when the code is not in the registry
 */
export function renderErrorCodeMarkdown(code: string): string | undefined {
  const row = byCode.get(code);
  if (row === undefined) return undefined;
  const lines = [
    `Source: ${absoluteDocsUrl(errorCodePageUrl(code))}`,
    "",
    `# ${code}`,
    "",
    `> ${oneLine(row.summary)}`,
    "",
    `Kind: \`${row.kind}\`.`,
    "",
    "## Fix",
    "",
    row.fix,
    "",
    "## Related pages",
    "",
  ];
  const related = relatedPages(code);
  if (related.length === 0) lines.push("None.", "");
  else {
    for (const page of related) {
      const note = oneLine(page.summary);
      const href = absoluteDocsUrl(markdownPathForHref(page.url));
      lines.push(note.length > 0 ? `- [${page.title}](${href}): ${note}` : `- [${page.title}](${href})`);
    }
    lines.push("");
  }
  return withMarkdownTwinIndex(lines.join("\n"));
}

/** The registry table in the Errors page body. `scripts/docs-reference.ts` writes the markers. */
const REGISTRY_TABLE = /\{\/\* BEGIN:error-code-index \*\/\}[\s\S]*?\{\/\* END:error-code-index \*\/\}/;

/**
 * Errors page body for its twin. The registry table becomes one line per code,
 * linking at that code's twin, and an in-page code link goes to the twin too,
 * because the row anchors exist only in the HTML.
 *
 * @param body - Processed markdown of the Errors page
 */
export function errorsPageTwinBody(body: string): string {
  if (!REGISTRY_TABLE.test(body)) throw new Error("the Errors page has no error-code-index table");
  const index = ERROR_FIXES.map(
    (row) => `- [\`${row.code}\`](${codeTwinUrl(row.code)}) \`${row.kind}\`: ${oneLine(row.summary)}`,
  );
  const lines = ["Each code is one page. A line here is the code, the kind, and the summary.", "", ...index];
  return body
    .replace(REGISTRY_TABLE, () => lines.join("\n"))
    .replace(/\]\(#okm(\d{4})\)/g, (_link, digits: string) => `](${codeTwinUrl(`OKM${digits}`)})`);
}

/**
 * Absolute URL of one code's twin.
 *
 * @param code - `OKM####`
 */
function codeTwinUrl(code: string): string {
  return absoluteDocsUrl(errorCodeMarkdownUrl(code));
}

/**
 * Handbook pages other than Errors whose body names this code.
 *
 * @param code - `OKM####`
 */
function relatedPages(code: string): readonly HandbookPage[] {
  return handbookPages().filter(
    (page) => page.url !== "/docs/reference/errors" && page.codes.includes(code),
  );
}

/**
 * Collapse whitespace to one line.
 *
 * @param value - Source text
 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
