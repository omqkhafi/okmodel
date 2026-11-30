/**
 * The handbook section gate.
 *
 * A heading that carries a `[feature="key"]` marker names a registry feature.
 * Its section is the text from that heading to the next heading of any level.
 * The section has to say something and show something:
 *
 * - at least {@link MIN_PROSE_WORDS} words of prose outside code, and
 * - at least one code fence that contains an anchor of that feature.
 *
 * The anchor is derived, not listed. For `index.nullsNotDistinct` under the
 * heading "Nulls not distinct", the anchor is the words `nulls not distinct`:
 * the last segment of the key, split at its capital letters, and the words of
 * the heading. A fence holds the anchor when its identifiers, split into
 * words at capitals, underscores, and punctuation, contain those words next
 * to each other, in order. `nullsNotDistinct`, `nulls_not_distinct`, and
 * `NULLS NOT DISTINCT` all hold it. A fence that shows a different feature
 * does not.
 *
 * A key whose program does not spell the feature's own name has an entry in
 * {@link ANCHOR_OVERRIDES}, and the entry carries the reason. There is no
 * other exemption. A section cannot opt out.
 *
 *   bun ./scripts/docs-sections.ts
 *   bun ./scripts/docs-sections.ts --report
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { exitOnProblems } from "./report.js";
import { repoRoot } from "./root.js";

/** Fewest words of prose a feature section carries. */
export const MIN_PROSE_WORDS = 40;

/** One heading and the text up to the next heading of any level. */
export type Section = {
  readonly path: string;
  readonly line: number;
  readonly level: number;
  readonly title: string;
  /** Registry key from the `[feature="..."]` marker, when the heading has one. */
  readonly feature: string | undefined;
  /** Section text outside code, with tags, tables, and link targets removed. */
  readonly prose: string;
  /** Fence bodies, including the language line's text. */
  readonly fences: readonly string[];
};

/** A written exception to the default anchor, with the reason it is needed. */
export type AnchorOverride = {
  /** Word groups. A fence holds the anchor when it holds any one group. */
  readonly anchors: readonly string[];
  readonly reason: string;
};

/**
 * Keys whose program does not spell the feature's name.
 *
 * The reason is the sentence a reader needs to see why the name is absent.
 */
export const ANCHOR_OVERRIDES: Readonly<Record<string, AnchorOverride>> = {
  "sequence.native": {
    anchors: ["sequence"],
    reason:
      "a native sequence is `sequence()` with no scope, reset, or when; the program never spells native",
  },
  "column.generatedExpression": {
    anchors: ["sql"],
    reason:
      "the expression is the `sql` text the `.generated()` callback returns; the program never spells expression",
  },
  "column.generatedVirtual": {
    anchors: ["stored false"],
    reason:
      "a virtual column is `.generated(..., { stored: false })`; the program never spells virtual",
  },
  "view.typed": {
    anchors: ["view"],
    reason: "a typed view is written `view(name, options, body)`; the program never spells typed",
  },
  "query.exprSelect": {
    anchors: ["as"],
    reason:
      "a named select expression is a `fragment` template with `.as(name)`; the program never says expr select",
  },
  "schema.core": {
    anchors: ["schema"],
    reason: "the section is about the `schema()` call itself; the program never says core",
  },
  "query.namedAggregates": {
    anchors: ["aggregate"],
    reason:
      "the call is `aggregate()` with named entries in `select`; the program never says named aggregates",
  },
  "query.relational": {
    anchors: ["include"],
    reason: "a related read is the `include` option on `find`; the program never says relational",
  },
  "query.window": {
    anchors: ["row number", "rank", "dense rank", "running total"],
    reason:
      "a window is one of the helpers `rowNumber`, `rank`, `denseRank`, and `runningTotal`; the program never says window",
  },
  "tooling.introspect": {
    anchors: ["pull"],
    reason: "introspection is the `okm pull` command; the program never says introspect",
  },
  "expr.core": {
    anchors: ["col"],
    reason: "every helper takes a column through `col()`; the program never says core or helpers",
  },
  "foreignKey.setNullColumns": {
    anchors: ["set null"],
    reason:
      "the column list is written `onDelete: { setNull: [...] }`; the program never says columns after it",
  },
  "foreignKey.composite": {
    anchors: ["foreign keys"],
    reason: "a composite key is the `foreignKeys` table option; the program never says composite",
  },
  "returning.write": {
    anchors: ["returning"],
    reason:
      "the option is `returning: true` or a field list on `update`; the program never says write",
  },
  "queryObserver.timing": {
    anchors: ["decode ms"],
    reason:
      "timing is read from the `decodeMs`, `queryMs`, and `queueMs` fields; the program never says timing",
  },
  "schema.identity": {
    anchors: ["primary key"],
    reason: "the page is about keys; the program writes `primaryKey`, never the word identity",
  },
  "identity.options": {
    anchors: ["t id"],
    reason: "the options belong to the `t.id()` call; the program never says options",
  },
  "range.operators": {
    anchors: ["contains", "adjacent", "before", "after", "is empty"],
    reason:
      "each range operator is its own call, `contains()`, `adjacent()`, `before()`, `after()`, `isEmpty()`; the program never says operators",
  },
  "tenancy.keyTypes": {
    anchors: ["type uuid", "type text", "type int", "type bigint"],
    reason:
      "the key type is the `type` option of the tenancy call; the program never says key types",
  },
  "roles.manage": {
    anchors: ["roles"],
    reason: "roles are declared under the `roles` config key; the program never says manage",
  },
  "grants.object": {
    anchors: ["grants"],
    reason: "the call is the `grants` option on a table; the program never says object",
  },
  "grants.column": {
    anchors: ["select"],
    reason: "a column grant is the object form `{ select: [...] }`; the program never says column",
  },
  "roles.membership": {
    anchors: ["member of"],
    reason: "membership is the `memberOf` role field; the program never says membership",
  },
  "grants.verify": {
    anchors: ["roles status"],
    reason: "login verification is the `okm roles status` command; the program never says verify",
  },
  "tooling.scratchCheck": {
    anchors: ["migrate check"],
    reason: "the four checks are the command `okm migrate check`; the program never says scratch",
  },
  "tooling.scratchReplay": {
    anchors: ["provision"],
    reason:
      "the comparison is the `--provision` flag of `okm migrate check`; the program never says scratch replay",
  },
  "tooling.lint": {
    anchors: ["okm check"],
    reason:
      "lint findings print from `okm check`, `okm generate`, and `okm migrate check`; no command says lint",
  },
  "steps.resumable": {
    anchors: ["lock wait"],
    reason:
      "a step that waits for a lock is retried under `--lock-wait`; the command never says resumable",
  },
  "query.rawTyped": {
    anchors: ["raw"],
    reason: "the call is `raw(handle, Row, mode, fragment)`; the program never says typed",
  },
  "index.covering": {
    anchors: ["include"],
    reason: "the call is `.include()`; the program never says covering",
  },
  "index.expression": {
    anchors: ["col"],
    reason: "an expression key is written with `col()` from okmodel/expr, inside `index()`",
  },
  "index.ordering": {
    anchors: ["desc", "nulls first", "nulls last", "ops"],
    reason:
      "order and operator class are the calls `.desc()`, `.nullsFirst()`, `.nullsLast()`, `.ops()`",
  },
  "index.partial": {
    anchors: ["where"],
    reason: "a partial index is `.where()` on the index; the program never says partial",
  },
  "index.storage": {
    anchors: ["with", "using"],
    reason: "storage parameters are `.with()` and the access method is `.using()`",
  },
};

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*$/;
const MARK =
  /\s+(?:\[((?:feature|engines)="[^"]*"(?:\s+(?:feature|engines)="[^"]*")*)\]|\{((?:feature|engines)="[^"]*"(?:\s+(?:feature|engines)="[^"]*")*)\})\s*$/;

/**
 * The sections of one page, in order. Frontmatter and fences are not headings.
 *
 * @param text - MDX source
 * @param path - Path printed with each section
 * @returns One entry per heading
 */
export function sectionsOf(text: string, path: string): readonly Section[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) start = end + 1;
  }
  type Open = { heading: Section; body: string[]; fences: string[] };
  const sections: Section[] = [];
  let open: Open | undefined;
  const close = (): void => {
    if (open === undefined) return;
    sections.push({ ...open.heading, prose: proseOf(open.body.join("\n")), fences: open.fences });
    open = undefined;
  };
  let fence: string[] | undefined;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\s*```/.test(line)) {
      if (fence === undefined) {
        fence = [];
      } else {
        open?.fences.push(fence.join("\n"));
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) {
      fence.push(line);
      continue;
    }
    const match = HEADING.exec(line);
    if (match !== null) {
      close();
      const raw = match[2] ?? "";
      const mark = MARK.exec(raw);
      const attrs = mark?.[1] ?? mark?.[2];
      const title = (mark === null ? raw : raw.slice(0, mark.index)).trim();
      open = {
        heading: {
          path,
          line: index + 1,
          level: (match[1] ?? "").length,
          title,
          feature: attrs === undefined ? undefined : /feature="([^"]+)"/.exec(attrs)?.[1],
          prose: "",
          fences: [],
        },
        body: [],
        fences: [],
      };
      continue;
    }
    open?.body.push(line);
  }
  close();
  return sections;
}

/**
 * Sections of every handbook page.
 *
 * @param root - Repository root
 * @returns Sections in path order
 */
export function handbookSections(root: string = repoRoot()): readonly Section[] {
  const base = join(root, "site/content/docs");
  const found: Section[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".mdx")) {
        found.push(...sectionsOf(readFileSync(path, "utf8"), path.slice(base.length + 1)));
      }
    }
  };
  walk(base);
  return found;
}

/**
 * Words of prose in a section body.
 *
 * Tags, table rows, and link targets are not prose. Inline code counts as a
 * word, because a sentence names the call it is about.
 *
 * @param body - Section text outside fences
 * @returns The prose, one space between words
 */
export function proseOf(body: string): string {
  return body
    .split("\n")
    .filter((line) => !/^\s*\|/.test(line))
    .join("\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/[`*_>#[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Word count of a prose string.
 *
 * @param prose - Output of {@link proseOf}
 */
export function wordCount(prose: string): number {
  return prose.length === 0 ? 0 : (prose.match(/[\p{L}\p{N}][\p{L}\p{N}'.-]*/gu)?.length ?? 0);
}

/**
 * Lower-case words of a name or a program: split at capitals, digits stay.
 *
 * @param text - A key segment, a heading, or fence source
 */
export function wordsOf(text: string): readonly string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/**
 * Word groups a fence has to hold one of, for a feature heading.
 *
 * @param key - Registry key
 * @param title - Heading text without the marker
 * @returns Groups of consecutive words
 */
export function anchorsFor(key: string, title: string): readonly (readonly string[])[] {
  const override = ANCHOR_OVERRIDES[key];
  if (override !== undefined) return override.anchors.map((anchor) => wordsOf(anchor));
  const segment = key.split(".").at(-1) ?? key;
  const groups = [wordsOf(segment), wordsOf(title.replace(/`/g, ""))];
  return groups.filter((group) => group.length > 0);
}

/**
 * Whether the fence holds the words in order, next to each other.
 *
 * @param fence - Fence source
 * @param anchor - Words of one anchor
 */
export function fenceHolds(fence: string, anchor: readonly string[]): boolean {
  const words = wordsOf(fence);
  for (let at = 0; at + anchor.length <= words.length; at += 1) {
    if (anchor.every((word, offset) => words[at + offset] === word)) return true;
  }
  return false;
}

/**
 * Problems for one section. A section with no feature marker has none.
 *
 * @param section - A parsed section
 * @returns Problem lines
 */
export function sectionProblems(section: Section): readonly string[] {
  const key = section.feature;
  if (key === undefined) return [];
  const where = `${section.path}:${String(section.line)} ${section.title} [${key}]`;
  const problems: string[] = [];
  const words = wordCount(section.prose);
  if (words < MIN_PROSE_WORDS) {
    problems.push(
      `docs-sections: ${where} has ${String(words)} words of prose, needs ${String(MIN_PROSE_WORDS)}`,
    );
  }
  if (section.fences.length === 0) {
    problems.push(`docs-sections: ${where} has no code fence`);
  } else {
    const anchors = anchorsFor(key, section.title);
    const shown = section.fences.some((fence) =>
      anchors.some((anchor) => fenceHolds(fence, anchor)),
    );
    if (!shown) {
      problems.push(
        `docs-sections: ${where} has no fence that shows ${anchors.map((anchor) => anchor.join(" ")).join(" or ")}`,
      );
    }
  }
  return problems;
}

/**
 * Problems for every feature section of the handbook.
 *
 * @param root - Repository root
 */
export function handbookSectionProblems(root: string = repoRoot()): readonly string[] {
  const sections = handbookSections(root);
  return [
    ...sections.flatMap((section) => sectionProblems(section)),
    ...repeatedSectionSentenceProblems(sections),
  ];
}

/**
 * Sentences of a feature section that another section repeats.
 *
 * Two sections that say the same thing in the same words leave the reader
 * guessing which one is the rule. A sentence of {@link MIN_SENTENCE} characters
 * or more that a feature section shares with any other section fails, on the
 * same page or on another.
 *
 * @param sections - Every section of the handbook
 */
export function repeatedSectionSentenceProblems(sections: readonly Section[]): readonly string[] {
  const owners = new Map<string, Section[]>();
  for (const section of sections) {
    for (const sentence of sentencesOf(section.prose)) {
      const list = owners.get(sentence);
      if (list === undefined) owners.set(sentence, [section]);
      else list.push(section);
    }
  }
  const problems: string[] = [];
  for (const [sentence, list] of owners) {
    if (list.length < 2 || !list.some((section) => section.feature !== undefined)) continue;
    const where = list.map((section) => `${section.path}:${String(section.line)}`).join(", ");
    problems.push(`docs-sections: sentence repeated in ${where}: ${sentence}`);
  }
  return problems.sort();
}

/** Shortest sentence the repeat check counts. */
const MIN_SENTENCE = 40;

function sentencesOf(prose: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (const sentence of prose.split(/(?<=[.!?])\s+/)) {
    const value = sentence.trim();
    if (value.length >= MIN_SENTENCE) found.add(value);
  }
  return found;
}

if (import.meta.main) {
  if (process.argv.includes("--report")) {
    const all = handbookSections();
    const featured = all.filter((section) => section.feature !== undefined);
    const failing = featured.filter((section) => sectionProblems(section).length > 0);
    const leaves = all.filter((section) => section.level >= 3);
    console.log(
      `feature sections ${String(featured.length)}, failing ${String(failing.length)}; leaf sections ${String(leaves.length)}, without a fence ${String(leaves.filter((section) => section.fences.length === 0).length)}`,
    );
  }
  exitOnProblems(handbookSectionProblems());
}
