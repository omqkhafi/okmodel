/**
 * Decision files: headers, slug names, citations, supersedes links, and the generated index.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  citedDecisionIds,
  codeCitationProblems,
  DECISIONS_INDEX,
  ensureDecisionIndex,
  loadDecisionRecords,
  parseDecisionFile,
  renderIndex,
  rulesProblems,
  slugFromTitle,
  SLUG_MAX,
  structureProblems,
  type DecisionRecord,
} from "../scripts/decisions.js";
import { checkDocs } from "../scripts/docs-check.js";
import { ensurePackedDocs } from "../scripts/docs-pack.js";
import { repoRoot } from "../scripts/root.js";

const root = repoRoot();
ensurePackedDocs(root);

/** A slug citation, built so this file does not cite what it only quotes. */
const cite = (slug: string): string => `decision:${slug}`;

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes files under a fresh directory and returns it. Keys are relative paths. */
function tree(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "okm-decisions-"));
  made.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** One decision file. */
function decision(
  id: string,
  title: string,
  extra: { readonly status?: string; readonly supersedes?: string } = {},
): string {
  return [
    `# ${id} — ${title}`,
    "",
    `- **Status:** ${extra.status ?? "accepted"}`,
    "- **Area:** docs",
    `- **Supersedes:** ${extra.supersedes ?? "none"}`,
    "",
    "---",
    "",
    "The body.",
    "",
  ].join("\n");
}

/** Every problem the repository checks report for a tree. */
function problemsFor(dir: string): readonly string[] {
  const loaded = loadDecisionRecords(dir);
  return [
    ...loaded.problems,
    ...structureProblems(loaded.records),
    ...checkDocs(join(dir, "docs")),
    ...codeCitationProblems(dir, loaded.records),
  ];
}

const SLUG_TITLE = "Decisions are named by slug";
const SLUG = "decisions-are-named-by-slug";

test("a new slug decision passes, and docs, src, scripts, and tests may cite it", () => {
  const dir = tree({
    "docs/decisions/D1.md": decision("D1", "First"),
    [`docs/decisions/${SLUG}.md`]: decision(SLUG, SLUG_TITLE),
    "docs/note.md": `See ${cite(SLUG)} and D1.\n`,
    "src/a.ts": `// ${cite(SLUG)}\nexport const a = 1;\n`,
    "scripts/b.ts": `// ${cite(SLUG)}\nexport const b = 1;\n`,
    "tests/c.test.ts": `// ${cite(SLUG)}\nexport const c = 1;\n`,
  });
  expect(problemsFor(dir)).toEqual([]);
});

test("numbered decisions may have gaps, and a citation of D380 resolves", () => {
  const dir = tree({
    "docs/decisions/D1.md": decision("D1", "First"),
    "docs/decisions/D380.md": decision("D380", "Last numbered"),
    "docs/note.md": "See D380.\n",
    "src/a.ts": "// D380\nexport const a = 1;\n",
  });
  expect(problemsFor(dir)).toEqual([]);
});

test("a duplicate slug fails, in the records and as a heading that is not the file name", () => {
  const record: DecisionRecord = {
    id: SLUG,
    title: SLUG_TITLE,
    status: { kind: "accepted" },
    areas: ["docs"],
    supersedes: [],
    body: "The body.",
  };
  expect(structureProblems([record, record])).toEqual([`duplicate decision id ${SLUG}`]);
  const dir = tree({
    [`docs/decisions/${SLUG}.md`]: decision(SLUG, SLUG_TITLE),
    "docs/decisions/another-slug.md": decision(SLUG, SLUG_TITLE),
  });
  const problems = problemsFor(dir);
  expect(problems).toContain(
    `docs/decisions/another-slug.md: heading ${SLUG} does not match the file name`,
  );
  expect(problems).toContain(`duplicate decision id ${SLUG}`);
});

test("a citation to a missing slug fails in docs, src, scripts, and tests, in any case", () => {
  const dir = tree({
    [`docs/decisions/${SLUG}.md`]: decision(SLUG, SLUG_TITLE),
    "docs/note.md": `See ${cite("no-such-decision")}.\n`,
    "src/a.ts": `// ${cite("no-such-decision")}\nexport const a = 1;\n`,
    "scripts/b.ts": `// ${cite("no-such-decision")}\nexport const b = 1;\n`,
    "tests/c.test.ts": `// ${cite("Decisions-Are-Named-By-Slug")}\nexport const c = 1;\n`,
  });
  const problems = problemsFor(dir);
  expect(problems).toContain("note.md references no-such-decision, which has no decision file");
  expect(problems).toContain("src/a.ts cites no-such-decision, which has no decision file");
  expect(problems).toContain("scripts/b.ts cites no-such-decision, which has no decision file");
  expect(problems).toContain(
    "tests/c.test.ts cites Decisions-Are-Named-By-Slug, which has no decision file",
  );
});

test("a slug is kebab-case, within the limit, unreserved, and the title's own", () => {
  const longSlug = slugFromTitle(
    "A decision whose title runs well past the sixty character slug limit",
  );
  expect(longSlug.length).toBeLessThanOrEqual(SLUG_MAX);
  const cases: readonly (readonly [string, string, string])[] = [
    ["wrong-slug", SLUG_TITLE, `slug is not derived from the title, expected ${SLUG}`],
    [`${longSlug}-and-more-words-than-fit`, "x", `over ${String(SLUG_MAX)}`],
    ["index", "Index", "index is a reserved name"],
    ["d12", "D12", "d12 is a reserved name"],
  ];
  for (const [id, title, expected] of cases) {
    const parsed = parseDecisionFile(decision(id, title), `${id}.md`);
    expect(parsed.problems.join("\n")).toContain(expected);
  }
  const strays = tree({
    "docs/decisions/Under_Score.md": decision("D1", "One"),
    "docs/decisions/D1.md": decision("D1", "One"),
  });
  expect(loadDecisionRecords(strays).problems).toEqual([
    "docs/decisions/Under_Score.md: neither D###.md nor a kebab-case slug",
  ]);
});

test("slugFromTitle keeps words, drops punctuation and accents, and cuts at a word", () => {
  expect(slugFromTitle("Named: by slug, not by number!")).toBe("named-by-slug-not-by-number");
  expect(slugFromTitle("Café  décor")).toBe("cafe-decor");
  expect(slugFromTitle("x".repeat(80))).toBe("x".repeat(SLUG_MAX));
  const long = slugFromTitle("One two three four five six seven eight nine ten eleven twelve");
  expect(long).toBe("one-two-three-four-five-six-seven-eight-nine-ten-eleven");
});

test("a citation is D### or the slug form, and prose that only names the form is not one", () => {
  expect(citedDecisionIds(`D7, D16a, ${cite("a-b")}, ${cite("a-b")} and decision: none`)).toEqual([
    "D7",
    "D16a",
    "a-b",
  ]);
  expect(citedDecisionIds(`D7 ${cite("a-b")}`, { numbered: false })).toEqual(["a-b"]);
  expect(citedDecisionIds("the decision:<slug> form")).toEqual([]);
});

test("supersedes links resolve between a slug and a numbered decision", () => {
  const ok = tree({
    "docs/decisions/D1.md": decision("D1", "Old", { status: `superseded by ${SLUG}` }),
    [`docs/decisions/${SLUG}.md`]: decision(SLUG, SLUG_TITLE, { supersedes: "D1" }),
  });
  expect(problemsFor(ok)).toEqual([]);
  const broken = tree({
    "docs/decisions/D1.md": decision("D1", "Old", { status: `superseded by ${SLUG}` }),
  });
  expect(problemsFor(broken)).toEqual([`D1 is superseded by ${SLUG}, which has no file`]);
});

test("the index lists numbered decisions first and slugs after, and is written on demand", () => {
  const dir = tree({
    "docs/decisions/D10.md": decision("D10", "Ten"),
    "docs/decisions/D9.md": decision("D9", "Nine"),
    "docs/decisions/D9a.md": decision("D9a", "Nine a"),
    [`docs/decisions/${SLUG}.md`]: decision(SLUG, SLUG_TITLE),
    "docs/decisions/another-one.md": decision("another-one", "Another one"),
  });
  ensureDecisionIndex(dir);
  const written = readFileSync(join(dir, DECISIONS_INDEX), "utf8");
  const rows = written
    .split("\n")
    .filter((line) => line.startsWith("| ["))
    .map((line) => /^\| \[([^\]]+)\]/.exec(line)?.[1]);
  expect(rows).toEqual(["D9", "D9a", "D10", "another-one", SLUG]);
  expect(written).toBe(renderIndex(loadDecisionRecords(dir).records));
});

test("the repository decisions parse, keep their numbers, and every citation resolves", () => {
  const loaded = loadDecisionRecords(root);
  expect(loaded.problems).toEqual([]);
  expect(structureProblems(loaded.records)).toEqual([]);
  const ids = new Set(loaded.records.map((record) => record.id));
  expect(ids.has("D380")).toBe(true);
  expect(ids.has("D16a")).toBe(true);
  expect(ids.has(SLUG)).toBe(true);
  expect(rulesProblems(root, loaded.records)).toEqual([]);
  expect(codeCitationProblems(root, loaded.records)).toEqual([]);
});
