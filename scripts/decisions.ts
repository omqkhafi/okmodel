/**
 * Decision records: one file each under `docs/decisions/`.
 *
 * A decision from before slugs is `D<number>.md` and is never renamed. A new
 * decision is `<slug>.md`: kebab-case, derived from the title, at most
 * {@link SLUG_MAX} characters. No number is handed out, so two pull requests
 * never claim the same one.
 *
 * Cite a numbered decision as `D###` and a slug decision as `decision:<slug>`.
 * {@link citedDecisionIds} is the one reader of both forms.
 *
 * `INDEX.md` is generated and not committed. `bun run docs:check` writes it
 * before it checks links, and `bun run decisions:index` writes it by hand.
 * `scripts/decision.ts` prints one record.
 */

import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Directory of decision files, relative to the repository root. */
export const DECISIONS_DIR = "docs/decisions";

/** Generated index, relative to the repository root. Not committed. */
export const DECISIONS_INDEX = "docs/decisions/INDEX.md";

/** Longest slug a decision file may have. */
export const SLUG_MAX = 60;

/** Closed set of area tags the index prints. */
export const DECISION_AREAS = [
  "contracts",
  "dialects",
  "adapters",
  "runtime",
  "tooling",
  "ci",
  "docs",
  "product",
] as const;

export type DecisionArea = (typeof DECISION_AREAS)[number];

/** Status stored in the header. The body is not edited to say this. */
export type DecisionStatus =
  | { readonly kind: "accepted" }
  | { readonly kind: "historical" }
  | { readonly kind: "superseded"; readonly by: string };

/** One decision record: the header and the body. `id` is `D###` or the slug. */
export type DecisionRecord = {
  readonly id: string;
  readonly title: string;
  readonly status: DecisionStatus;
  readonly areas: readonly DecisionArea[];
  readonly supersedes: readonly string[];
  readonly body: string;
};

/** Files in the decisions directory that are not decisions. */
const NOT_DECISIONS: ReadonlySet<string> = new Set(["INDEX", "_template", "notes"]);

/** Slugs that would collide with those files on a case-insensitive disk. */
const RESERVED_SLUGS: ReadonlySet<string> = new Set(["index", "notes"]);

const NUMBERED_SOURCE = "D\\d+[a-z]?";
const SLUG_SOURCE = "[a-z0-9]+(?:-[a-z0-9]+)*";
const ID_SOURCE = `(?:${NUMBERED_SOURCE}|${SLUG_SOURCE})`;
const NUMBERED = new RegExp(`^${NUMBERED_SOURCE}$`);
const SLUG = new RegExp(`^${SLUG_SOURCE}$`);
const NUMBERED_PARTS = /^D(\d+)([a-z]?)$/;
const LOOKS_NUMBERED = /^d\d+[a-z]?$/;

/**
 * Whether a string is a numbered id: `D`, digits, and an optional letter.
 *
 * @param id - Candidate id
 */
export function isNumberedId(id: string): boolean {
  return NUMBERED.test(id);
}

/**
 * The slug a title derives: lower case, letters and digits, one hyphen between
 * words. Over {@link SLUG_MAX} it keeps the whole words that fit.
 *
 * @param title - Decision title
 */
export function slugFromTitle(title: string): string {
  const words = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (words.length <= SLUG_MAX) return words;
  const cut = words.slice(0, SLUG_MAX + 1);
  const boundary = cut.lastIndexOf("-");
  return boundary > 0 ? cut.slice(0, boundary) : cut.slice(0, SLUG_MAX);
}

/**
 * Whether a string names a decision: a numbered id or a well-formed slug.
 *
 * @param id - Candidate id
 */
export function isDecisionId(id: string): boolean {
  if (isNumberedId(id)) return true;
  return (
    SLUG.test(id) && id.length <= SLUG_MAX && !RESERVED_SLUGS.has(id) && !LOOKS_NUMBERED.test(id)
  );
}

/**
 * Problems with one id and its title. A numbered id has none. A slug is
 * kebab-case, within {@link SLUG_MAX}, not reserved, and the title's own slug.
 *
 * @param id - File stem and heading id
 * @param title - Heading title
 * @param where - Path printed in problems
 */
function idProblems(id: string, title: string, where: string): readonly string[] {
  if (isNumberedId(id)) return [];
  if (!SLUG.test(id)) return [`${where}: ${id} is neither D### nor a kebab-case slug`];
  if (id.length > SLUG_MAX) {
    return [`${where}: slug is ${String(id.length)} characters, over ${String(SLUG_MAX)}`];
  }
  if (LOOKS_NUMBERED.test(id) || RESERVED_SLUGS.has(id)) {
    return [`${where}: ${id} is a reserved name`];
  }
  const expected = slugFromTitle(title);
  if (id !== expected) {
    return [`${where}: slug is not derived from the title, expected ${expected}`];
  }
  return [];
}

/**
 * Every decision id cited in a text, once each, in order of first use.
 *
 * `D###` is a numbered citation and `decision:<slug>` a slug citation. A slug
 * citation is read in any letter case, so a wrong case is reported as a
 * missing file and not skipped.
 *
 * @param text - Markdown or source text
 * @param forms - `numbered: false` reads slug citations only. Code outside
 *   `src/` uses `D1` and similar for other things
 */
export function citedDecisionIds(
  text: string,
  forms: { readonly numbered: boolean } = { numbered: true },
): readonly string[] {
  const found = new Set<string>();
  if (forms.numbered) {
    for (const match of text.matchAll(new RegExp(`\\b(${NUMBERED_SOURCE})\\b`, "g"))) {
      if (match[1] !== undefined) found.add(match[1]);
    }
  }
  for (const match of text.matchAll(/\bdecision:([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)/g)) {
    if (match[1] !== undefined) found.add(match[1]);
  }
  return [...found];
}

/**
 * Header status line.
 *
 * @param status - Parsed status
 */
export function statusText(status: DecisionStatus): string {
  if (status.kind === "superseded") return `superseded by ${status.by}`;
  return status.kind;
}

/**
 * Parses a decision file.
 *
 * @param text - File contents
 * @param where - Path printed in problems
 */
export function parseDecisionFile(
  text: string,
  where: string,
): { readonly record?: DecisionRecord; readonly problems: readonly string[] } {
  const problems: string[] = [];
  const splitAt = text.indexOf("\n---\n");
  if (splitAt === -1) return { problems: [`${where}: missing header rule`] };
  const header = text.slice(0, splitAt);
  let body = text.slice(splitAt + "\n---\n".length);
  if (body.startsWith("\n")) body = body.slice(1);
  if (body.endsWith("\n")) body = body.slice(0, -1);
  const lines = header.split("\n");
  const heading = lines[0] ?? "";
  const headingMatch = new RegExp(`^# (${ID_SOURCE}) — (.*)$`).exec(heading);
  if (headingMatch?.[1] === undefined || headingMatch[2] === undefined) {
    return { problems: [`${where}: heading is not '# <id> — title'`] };
  }
  const id = headingMatch[1];
  const title = headingMatch[2];
  const statusLine = lines[2] ?? "";
  const areaLine = lines[3] ?? "";
  const supersedesLine = lines[4] ?? "";
  if (lines[1] !== "") problems.push(`${where}: header is not separated`);
  const statusMatch = new RegExp(
    `^- \\*\\*Status:\\*\\* (accepted|historical|superseded by (${ID_SOURCE}))$`,
  ).exec(statusLine);
  if (statusMatch === null) problems.push(`${where}: status line does not parse`);
  const areaMatch = /^- \*\*Area:\*\* (\S.*)$/.exec(areaLine);
  if (areaMatch?.[1] === undefined) problems.push(`${where}: area line does not parse`);
  const supersedesMatch = /^- \*\*Supersedes:\*\* (\S.*)$/.exec(supersedesLine);
  if (supersedesMatch?.[1] === undefined) problems.push(`${where}: supersedes line does not parse`);
  problems.push(...idProblems(id, title, where));
  if (problems.length > 0 || statusMatch === null || areaMatch?.[1] === undefined) {
    return { problems };
  }
  const areas = areaMatch[1].split(", ").filter((area) => area.length > 0);
  const known = new Set<string>(DECISION_AREAS);
  for (const area of areas) {
    if (!known.has(area)) problems.push(`${where}: unknown area ${area}`);
  }
  let status: DecisionStatus;
  if (statusMatch[1] === "accepted") status = { kind: "accepted" };
  else if (statusMatch[1] === "historical") status = { kind: "historical" };
  else if (statusMatch[2] !== undefined) status = { kind: "superseded", by: statusMatch[2] };
  else status = { kind: "accepted" };
  const supersedes =
    supersedesMatch?.[1] === "none"
      ? []
      : (supersedesMatch?.[1] ?? "").split(", ").filter((item) => item.length > 0);
  for (const prior of supersedes) {
    if (!isDecisionId(prior)) problems.push(`${where}: supersedes ${prior} is not an id`);
  }
  if (problems.length > 0) return { problems };
  return {
    record: {
      id,
      title,
      status,
      areas: areas as DecisionArea[],
      supersedes,
      body,
    },
    problems,
  };
}

/**
 * Numbered ids first, by number and then letter suffix (`D16` before `D16a`).
 * Slugs follow in alphabetical order.
 *
 * @param left - Decision id
 * @param right - Decision id
 */
export function compareDecisionIds(left: string, right: string): number {
  const a = NUMBERED_PARTS.exec(left);
  const b = NUMBERED_PARTS.exec(right);
  if (a === null || b === null) {
    if (a !== null) return -1;
    if (b !== null) return 1;
    return left.localeCompare(right);
  }
  const an = Number(a[1]);
  const bn = Number(b[1]);
  if (an !== bn) return an - bn;
  return (a[2] ?? "").localeCompare(b[2] ?? "");
}

/**
 * Index page. One row per decision.
 *
 * @param records - Records to list
 */
export function renderIndex(records: readonly DecisionRecord[]): string {
  const lines = [
    "# Decision index",
    "",
    "Generated by `bun run decisions:index` and by `bun run docs:check`. Not committed.",
    "",
    "| Id | Title | Status | Area |",
    "| --- | --- | --- | --- |",
  ];
  const ordered = [...records].sort((left, right) => compareDecisionIds(left.id, right.id));
  for (const record of ordered) {
    const title = record.title.replaceAll("|", "\\|");
    lines.push(
      `| [${record.id}](${record.id}.md) | ${title} | ${statusText(record.status)} | ${record.areas.join(", ")} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * Decision file stems and stray `.md` names in a directory.
 *
 * @param dir - Directory that holds the files. Missing means no listing
 */
function listDecisionFiles(
  dir: string,
): { readonly ids: readonly string[]; readonly strays: readonly string[] } | undefined {
  if (!existsSync(dir)) return undefined;
  const ids: string[] = [];
  const strays: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md")) continue;
    const stem = name.slice(0, -".md".length);
    if (NOT_DECISIONS.has(stem)) continue;
    if (isDecisionId(stem)) ids.push(stem);
    else strays.push(name);
  }
  return { ids, strays };
}

/**
 * Decision ids named by the files in a directory.
 *
 * @param dir - Directory that holds the files. Missing means no set
 */
export function decisionIdsIn(dir: string): ReadonlySet<string> | undefined {
  const listing = listDecisionFiles(dir);
  return listing === undefined ? undefined : new Set(listing.ids);
}

/**
 * Loads every decision file under `docs/decisions/`.
 *
 * @param root - Repository root
 */
export function loadDecisionRecords(root: string): {
  readonly records: readonly DecisionRecord[];
  readonly problems: readonly string[];
} {
  const dir = join(root, DECISIONS_DIR);
  const listing = listDecisionFiles(dir);
  if (listing === undefined) return { records: [], problems: [`missing ${DECISIONS_DIR}`] };
  const records: DecisionRecord[] = [];
  const problems: string[] = listing.strays.map(
    (name) => `${DECISIONS_DIR}/${name}: neither D###.md nor a kebab-case slug`,
  );
  for (const id of listing.ids) {
    const where = `${DECISIONS_DIR}/${id}.md`;
    const parsed = parseDecisionFile(readFileSync(join(dir, `${id}.md`), "utf8"), where);
    problems.push(...parsed.problems);
    if (parsed.record === undefined) continue;
    if (parsed.record.id !== id) {
      problems.push(`${where}: heading ${parsed.record.id} does not match the file name`);
    }
    records.push(parsed.record);
  }
  return { records, problems };
}

/**
 * Ids are unique and supersedes links meet. Numbers may have gaps.
 *
 * @param records - Loaded records
 */
export function structureProblems(records: readonly DecisionRecord[]): readonly string[] {
  const problems: string[] = [];
  const byId = new Map<string, DecisionRecord>();
  for (const record of records) {
    if (byId.has(record.id)) problems.push(`duplicate decision id ${record.id}`);
    byId.set(record.id, record);
  }
  for (const record of records) {
    if (record.status.kind === "superseded") {
      const successor = byId.get(record.status.by);
      if (successor === undefined) {
        problems.push(`${record.id} is superseded by ${record.status.by}, which has no file`);
      } else if (!successor.supersedes.includes(record.id)) {
        problems.push(`${record.status.by} does not supersede ${record.id}`);
      }
    }
    for (const prior of record.supersedes) {
      const target = byId.get(prior);
      if (target === undefined) {
        problems.push(`${record.id} supersedes ${prior}, which has no file`);
        continue;
      }
      if (target.status.kind !== "superseded" || target.status.by !== record.id) {
        problems.push(`${prior} is not superseded by ${record.id}`);
      }
    }
  }
  return problems;
}

/**
 * Every decision cited from `docs/rules.md` exists and is still in force.
 *
 * Superseded and historical records are not rules.
 *
 * @param root - Repository root
 * @param records - Loaded records
 */
export function rulesProblems(root: string, records: readonly DecisionRecord[]): readonly string[] {
  const path = join(root, "docs/rules.md");
  if (!existsSync(path)) return ["missing docs/rules.md"];
  const byId = new Map(records.map((record) => [record.id, record]));
  const problems: string[] = [];
  for (const id of citedDecisionIds(readFileSync(path, "utf8"))) {
    const record = byId.get(id);
    if (record === undefined) {
      problems.push(`docs/rules.md cites ${id}, which has no decision file`);
      continue;
    }
    if (record.status.kind === "superseded") {
      problems.push(`docs/rules.md cites ${id}, superseded by ${record.status.by}`);
    } else if (record.status.kind === "historical") {
      problems.push(`docs/rules.md cites ${id}, which is historical`);
    }
  }
  return problems;
}

/** Code directories read for citations, and whether `D###` counts there. */
const CODE_CITATION_ROOTS: readonly { readonly dir: string; readonly numbered: boolean }[] = [
  { dir: "src", numbered: true },
  { dir: "scripts", numbered: false },
  { dir: "packages", numbered: false },
  { dir: "tests", numbered: false },
];

/** Directories no citation scan enters. Fixtures hold deliberate bad citations. */
const SKIPPED_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist", "fixtures"]);

/**
 * Every decision cited in code and tests has a decision file.
 *
 * `src/` is read for both forms. `scripts/`, `packages/`, and `tests/` use
 * `D1` and similar for other things, so only `decision:<slug>` counts there.
 *
 * @param root - Repository root
 * @param records - Loaded records
 */
export function codeCitationProblems(
  root: string,
  records: readonly DecisionRecord[],
): readonly string[] {
  const ids = new Set(records.map((record) => record.id));
  const problems: string[] = [];
  for (const { dir, numbered } of CODE_CITATION_ROOTS) {
    for (const file of walkTypeScript(join(root, dir))) {
      for (const id of citedDecisionIds(readFileSync(file, "utf8"), { numbered })) {
        if (!ids.has(id)) {
          problems.push(`${file.slice(root.length + 1)} cites ${id}, which has no decision file`);
        }
      }
    }
  }
  return problems;
}

function walkTypeScript(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...walkTypeScript(path));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

/**
 * Writes `INDEX.md` from loaded records. Test files write it while others
 * read it, so it is renamed into place and never read half written.
 *
 * @param root - Repository root
 * @param records - Loaded records
 */
export function writeDecisionIndex(root: string, records: readonly DecisionRecord[]): void {
  const next = join(root, `.decisions-index-${process.pid}.tmp`);
  writeFileSync(next, renderIndex(records));
  renameSync(next, join(root, DECISIONS_INDEX));
}

/**
 * Writes `INDEX.md` for a test that reads docs links. The file is not
 * committed, so a clean checkout has none. A file that does not parse is left
 * out here and reported by {@link loadDecisionRecords}.
 *
 * @param root - Repository root
 */
export function ensureDecisionIndex(root: string): void {
  writeDecisionIndex(root, loadDecisionRecords(root).records);
}
