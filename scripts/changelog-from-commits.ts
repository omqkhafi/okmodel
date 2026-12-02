/**
 * Builds changelog notes from merged pull request titles, and a 0.11 Added
 * draft from the feature registries.
 *
 * Squash merges keep the pull request title as the commit subject. A release
 * reads those subjects since the last `vX.Y.Z` tag. `bump next` does not call
 * this: a prerelease publish only moves the version. `--added` prints the
 * registry draft and does not write `changelog.md`.
 *
 *   bun ./scripts/changelog-from-commits.ts
 *   bun ./scripts/changelog-from-commits.ts --added
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Registry } from "../src/tooling/capabilities/types.js";
import { repoRoot } from "./root.js";

/** One commit on the release range. */
export type CommitNote = {
  /** First line, the pull request title for a squash merge. */
  readonly subject: string;
  /** Rest of the message. A `BREAKING CHANGE:` line marks the note. */
  readonly body: string;
};

/** Changelog areas, in the order a large group prints them. */
export const CHANGELOG_AREAS = [
  "contracts",
  "dialects",
  "adapters",
  "runtime",
  "tooling",
  "docs",
] as const;

const TYPES = "feat|fix|perf|docs|test|chore|refactor|security";

const SUBJECT = new RegExp(
  `^(${TYPES})(?:\\(([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\\))?(!)?:\\s+(\\S.*?)(?:\\s+\\(#\\d+\\))?$`,
);

const GROUP_HEADINGS = [
  ["breaking", "### 💥 Breaking Changes"],
  ["added", "### ✨ Added"],
  ["changed", "### ♻️ Changed"],
  ["fixed", "### 🐛 Fixed"],
  ["security", "### 🔒 Security"],
] as const;

type GroupKey = (typeof GROUP_HEADINGS)[number][0];

type Note = {
  readonly group: GroupKey;
  readonly area: (typeof CHANGELOG_AREAS)[number] | "tooling";
  readonly text: string;
};

/**
 * Turns conventional commit subjects into changelog groups.
 *
 * `feat` is Added, `fix` is Fixed, `perf` and `refactor` are Changed, and
 * `security` is Security. `docs`, `test`, and `chore` are omitted. A `!`
 * before the colon, or a `BREAKING CHANGE:` line in the body, is Breaking
 * Changes and is not repeated in the type group. A group with eight or more
 * bullets gains `####` area headings.
 *
 * @param commits - Subjects and bodies, oldest first
 * @returns Markdown for `## Unreleased`, or an empty string when nothing qualifies
 */
export function changelogFromCommits(commits: readonly CommitNote[]): string {
  const notes: Note[] = [];
  for (const commit of commits) {
    const note = noteFromCommit(commit);
    if (note !== undefined) notes.push(note);
  }
  const blocks: string[] = [];
  for (const [key, heading] of GROUP_HEADINGS) {
    const group = notes.filter((note) => note.group === key);
    if (group.length === 0) continue;
    blocks.push(renderGroup(heading, group));
  }
  return blocks.join("\n");
}

/**
 * Inserts generated notes into an empty `## Unreleased` section.
 *
 * @param raw - Full changelog text
 * @param notes - Markdown from {@link changelogFromCommits}, without a `##` heading
 * @returns The changelog with those notes under Unreleased
 */
export function insertUnreleasedNotes(raw: string, notes: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^## Unreleased\s*$/.test(line));
  if (start === -1) throw new Error("changelog.md has no ## Unreleased section");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start + 1);
  const after = lines.slice(end);
  const body = notes.trim();
  return [...before, "", body, "", ...after].join("\n").replace(/\n{3,}/g, "\n\n");
}

/**
 * The newest bare `vX.Y.Z` tag, ignoring prerelease tags.
 *
 * @param root - Repository root
 * @returns The tag, or undefined when none exists
 */
export function lastReleaseTag(root: string): string | undefined {
  const proc = Bun.spawnSync(["git", "tag", "--list", "v*", "--sort=-v:refname"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return undefined;
  for (const line of proc.stdout.toString().split("\n")) {
    const tag = line.trim();
    if (/^v\d+\.\d+\.\d+$/.test(tag)) return tag;
  }
  return undefined;
}

/**
 * Commit subjects and bodies after `rev`, oldest first.
 *
 * @param root - Repository root
 * @param rev - Exclusive start, usually the last release tag
 * @returns One entry per commit
 */
export function readCommitsSince(root: string, rev: string): readonly CommitNote[] {
  const proc = Bun.spawnSync(
    ["git", "log", "--reverse", `${rev}..HEAD`, "--pretty=format:%s%x1e%b%x1f"],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    const detail = proc.stderr.toString().trim();
    throw new Error(`git log ${rev}..HEAD failed${detail === "" ? "" : `: ${detail}`}`);
  }
  const notes: CommitNote[] = [];
  for (const record of proc.stdout.toString().split("\x1f")) {
    if (record.trim() === "") continue;
    const split = record.indexOf("\x1e");
    if (split === -1) {
      notes.push({ subject: record.trim(), body: "" });
      continue;
    }
    notes.push({
      subject: record.slice(0, split).trim(),
      body: record.slice(split + 1).trim(),
    });
  }
  return notes;
}

/**
 * Notes for `## Unreleased` from commits after the last bare release tag.
 *
 * @param root - Repository root
 * @returns Generated markdown, or an empty string when there is no tag or no qualifying commit
 */
export function notesSinceLastRelease(root: string): string {
  const tag = lastReleaseTag(root);
  if (tag === undefined) return "";
  return changelogFromCommits(readCommitsSince(root, tag));
}

function noteFromCommit(commit: CommitNote): Note | undefined {
  const match = SUBJECT.exec(commit.subject.trim());
  if (match === null) return undefined;
  const type = match[1];
  const scope = match[2];
  const bang = match[3];
  const summary = match[4];
  if (type === undefined || summary === undefined) return undefined;
  const breaking = bang === "!" || /^BREAKING CHANGE:/m.test(commit.body);
  if (!breaking && (type === "docs" || type === "test" || type === "chore")) return undefined;
  const group: GroupKey = breaking
    ? "breaking"
    : type === "feat"
      ? "added"
      : type === "fix"
        ? "fixed"
        : type === "security"
          ? "security"
          : "changed";
  return {
    group,
    area: areaForScope(scope),
    text: sentence(summary),
  };
}

function areaForScope(scope: string | undefined): Note["area"] {
  if (scope === "ci") return "tooling";
  if (scope !== undefined && (CHANGELOG_AREAS as readonly string[]).includes(scope)) {
    return scope as Note["area"];
  }
  return "tooling";
}

function sentence(summary: string): string {
  const trimmed = summary.trim();
  const cased = trimmed.length === 0 ? trimmed : `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`;
  return /[.!?]$/.test(cased) ? cased : `${cased}.`;
}

function renderGroup(heading: string, notes: readonly Note[]): string {
  if (notes.length < 8) {
    return `${heading}\n\n${notes.map((note) => `- ${note.text}`).join("\n")}\n`;
  }
  const blocks = [heading, ""];
  for (const area of CHANGELOG_AREAS) {
    const rows = notes.filter((note) => note.area === area);
    if (rows.length === 0) continue;
    blocks.push(`#### ${area}`, "", ...rows.map((note) => `- ${note.text}`), "");
  }
  return `${blocks.join("\n").trimEnd()}\n`;
}

/** One handbook page that names registry keys. */
export type AddedFeaturePage = {
  /** Path under `site/content/docs`, forward slashes. */
  readonly path: string;
  /** Frontmatter `since`. */
  readonly since: string;
  /** Frontmatter `feature`, when the page sets one. */
  readonly feature?: string;
  /** Frontmatter `title`, when the page sets one. */
  readonly title?: string;
  /** Frontmatter `summary`, the page's one sentence, when the page sets one. */
  readonly summary?: string;
  /** Keys named in frontmatter or on a heading. */
  readonly keys: readonly string[];
};

/**
 * The next minor after a package version.
 *
 * `0.10.6` is `0.11`. A prerelease suffix is ignored.
 *
 * @param version - `package.json` version
 * @returns `major.minor` of the unreleased train
 */
export function unreleasedMinor(version: string): string {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(`changelog: ${version} is not a package version`);
  }
  return `${match[1]}.${String(Number(match[2]) + 1)}`;
}

/**
 * Proof registries the Added draft reads, in line order.
 *
 * Another dialect pack is appended here. The import stays inside the
 * function so loading this module does not load the registry.
 *
 * @returns Frozen feature tables
 */
export async function featureRegistries(): Promise<readonly Registry[]> {
  const { POSTGRES_FEATURES } = await import("../src/tooling/capabilities/postgres.js");
  return [POSTGRES_FEATURES];
}

/**
 * Feature keys from the proof registries, in registry order.
 *
 * A key that appears in two registries is kept from the first.
 *
 * @param registries - Frozen feature tables
 * @returns Dotted keys
 */
export function registryFeatureKeys(registries: readonly Registry[]): readonly string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const registry of registries) {
    for (const key of Object.keys(registry)) {
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

/**
 * Added notes for registry keys whose page `since` is the unreleased minor.
 *
 * One line for each handbook page, not for each key: the page's title as a link, the page's one
 * sentence, and the registry keys it shows. A key goes under the page that carries its feature
 * heading or frontmatter, else the first page that names it. Pages are grouped under the area
 * headings a large changelog group already uses, in path order.
 *
 * @param keys - Registry keys, in the order to print inside a page
 * @param pages - Handbook pages that name those keys
 * @param minor - Unreleased minor, such as `0.11`
 * @returns Markdown under `### ✨ Added`, or an empty string when no page matches
 */
export function addedFromFeatures(
  keys: readonly string[],
  pages: readonly AddedFeaturePage[],
  minor: string,
): string {
  const byPage = new Map<AddedFeaturePage, string[]>();
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) continue;
    const page = pageForKey(key, pages, minor);
    if (page === undefined) continue;
    seen.add(key);
    const list = byPage.get(page);
    if (list === undefined) byPage.set(page, [key]);
    else list.push(key);
  }
  if (byPage.size === 0) return "";
  const blocks = ["### ✨ Added", ""];
  for (const area of CHANGELOG_AREAS) {
    const rows = pages
      .filter((page) => byPage.has(page) && areaForPage(page.path) === area)
      .map((page) => pageLine(page, byPage.get(page) ?? []));
    if (rows.length === 0) continue;
    blocks.push(`#### ${area}`, "", ...rows, "");
  }
  return `${blocks.join("\n").trimEnd()}\n`;
}

function pageLine(page: AddedFeaturePage, keys: readonly string[]): string {
  const title = page.title ?? page.path.replace(/\.mdx$/, "");
  const summary = page.summary === undefined ? "" : ` ${page.summary}`;
  return `- [${title}](${pageUrl(page.path)}):${summary} Features: ${keys.map((key) => `\`${key}\``).join(", ")}.`;
}

/**
 * Handbook pages under `site/content/docs` that set `since`.
 *
 * @param root - Repository root
 * @returns Pages in path order
 */
export function handbookFeaturePages(root: string = repoRoot()): readonly AddedFeaturePage[] {
  const dir = join(root, "site/content/docs");
  const pages: AddedFeaturePage[] = [];
  walkHandbook(dir, dir, pages);
  pages.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return pages;
}

/**
 * The Added draft for the unreleased minor of this package.
 *
 * @param root - Repository root
 * @param version - Package version the unreleased minor follows; the live `package.json` version when omitted
 * @returns Markdown, or an empty string when no page matches
 */
export async function addedDraft(
  root: string = repoRoot(),
  version: string = packageVersion(root),
): Promise<string> {
  return addedFromFeatures(
    registryFeatureKeys(await featureRegistries()),
    handbookFeaturePages(root),
    unreleasedMinor(version),
  );
}

const FOLDER_AREA: Readonly<Record<string, (typeof CHANGELOG_AREAS)[number]>> = {
  schema: "dialects",
  queries: "runtime",
  frameworks: "runtime",
  migrations: "tooling",
  operate: "tooling",
  reference: "docs",
  concepts: "docs",
  guides: "docs",
  start: "docs",
  ai: "docs",
};

function pageForKey(
  key: string,
  pages: readonly AddedFeaturePage[],
  minor: string,
): AddedFeaturePage | undefined {
  const matches = pages.filter((page) => sameMinor(page.since, minor) && page.keys.includes(key));
  return matches.find((page) => page.feature === key) ?? matches[0];
}

function sameMinor(since: string, minor: string): boolean {
  const got = /^(\d+)\.(\d+)/.exec(since);
  const want = /^(\d+)\.(\d+)/.exec(minor);
  if (got?.[1] === undefined || got[2] === undefined) return since === minor;
  if (want?.[1] === undefined || want[2] === undefined) return false;
  return got[1] === want[1] && got[2] === want[2];
}

function areaForPage(path: string): (typeof CHANGELOG_AREAS)[number] {
  const folder = path.split("/")[0] ?? "";
  return FOLDER_AREA[folder] ?? "tooling";
}

function pageUrl(path: string): string {
  const slug = path.replace(/\.mdx$/, "").replace(/\/index$/, "");
  const tail = slug === "index" || slug.length === 0 ? "" : `/${slug}`;
  return `https://okm.omqkhafi.dev/docs${tail}`;
}

function walkHandbook(root: string, dir: string, pages: AddedFeaturePage[]): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      walkHandbook(root, path, pages);
      continue;
    }
    if (!name.endsWith(".mdx")) continue;
    const text = readFileSync(path, "utf8");
    const since = /^since:\s*"([^"]+)"/m.exec(text)?.[1];
    if (since === undefined) continue;
    const feature = /^feature:\s*"?([A-Za-z0-9_.-]+)"?\s*$/m.exec(text)?.[1];
    const title = frontmatterValue(text, "title");
    const summary = frontmatterValue(text, "summary");
    pages.push({
      path: path
        .slice(root.length + 1)
        .split("\\")
        .join("/"),
      since,
      ...(feature === undefined ? {} : { feature }),
      ...(title === undefined ? {} : { title }),
      ...(summary === undefined ? {} : { summary }),
      keys: featureKeysIn(text),
    });
  }
}

function frontmatterValue(text: string, name: string): string | undefined {
  const head = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const raw = new RegExp(`^${name}:\\s*(.+?)\\s*$`, "m").exec(head)?.[1];
  if (raw === undefined) return undefined;
  const quoted = /^"(.*)"$/.exec(raw) ?? /^'(.*)'$/.exec(raw);
  return quoted?.[1] ?? raw;
}

function featureKeysIn(text: string): readonly string[] {
  const body = text.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, ""));
  const keys: string[] = [];
  for (const match of body.matchAll(/^feature:\s*"?([A-Za-z0-9_.-]+)"?\s*$/gm)) {
    if (match[1] !== undefined) keys.push(match[1]);
  }
  for (const match of body.matchAll(/[{[][^}\n]*\bfeature="([^"]+)"[^}\n]*[}\]]/g)) {
    if (match[1] !== undefined) keys.push(match[1]);
  }
  return keys;
}

function packageVersion(root: string): string {
  const parsed: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (typeof parsed !== "object" || parsed === null || !("version" in parsed)) {
    throw new Error("changelog: package.json has no version");
  }
  const version = parsed.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("changelog: package.json version is not a string");
  }
  return version;
}

if (import.meta.main) {
  const notes = process.argv.includes("--added")
    ? await addedDraft(repoRoot())
    : notesSinceLastRelease(repoRoot());
  process.stdout.write(notes.length === 0 ? "" : `${notes.trimEnd()}\n`);
}
