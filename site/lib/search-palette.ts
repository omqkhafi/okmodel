/**
 * Pure helpers for the search palette: the links it offers before a query,
 * the recent-pages list, response parsing, highlighting, and grouping. The
 * palette component holds only state and markup, so a test covers every rule
 * here without a browser.
 *
 * Type-only import from `search-docs`: the palette is a client module and
 * must not pull the handbook index.
 */

import type { SearchResult } from "./search-docs";
import { githubRepoUrl } from "./shared";

/** How a palette link opens. */
export type PaletteTarget = "route" | "hard" | "blank";

/** One fixed link the palette can show. */
export interface PaletteLink {
  /** Stable key, also the `cmdk` item value suffix. */
  readonly id: string;
  readonly title: string;
  /** One short line under the title. */
  readonly hint: string;
  readonly href: string;
  readonly target: PaletteTarget;
  /** Extra words that make the link match a query. */
  readonly keywords: readonly string[];
}

/** Pages a first-time reader wants, shown before anything is typed. */
export const START_LINKS: readonly PaletteLink[] = [
  {
    id: "installation",
    title: "Installation",
    hint: "Install okmodel and open a client",
    href: "/docs/start/installation",
    target: "route",
    keywords: ["install", "setup", "bun", "npm"],
  },
  {
    id: "first-query",
    title: "First query",
    hint: "Run a first query in a few minutes",
    href: "/docs/start/first-query",
    target: "route",
    keywords: ["quickstart", "getting started"],
  },
  {
    id: "cheat-sheet",
    title: "Cheat sheet",
    hint: "The commands and calls you use every day",
    href: "/docs/start/cheat-sheet",
    target: "route",
    keywords: ["reference", "commands", "cheatsheet"],
  },
  {
    id: "read-rows",
    title: "Read rows",
    hint: "Filter, sort, and page a read",
    href: "/docs/queries/read-rows",
    target: "route",
    keywords: ["select", "find", "query"],
  },
  {
    id: "errors",
    title: "Errors",
    hint: "Every OKM code and its fix",
    href: "/docs/reference/errors",
    target: "route",
    keywords: ["okm", "error codes", "troubleshoot"],
  },
  {
    id: "cli",
    title: "CLI",
    hint: "The okm command",
    href: "/docs/reference/cli",
    target: "route",
    keywords: ["okm", "command", "migrate"],
  },
];

/** Site-level shortcuts. The theme toggle is added by the component. */
export const SITE_LINKS: readonly PaletteLink[] = [
  {
    id: "changelog",
    title: "Changelog",
    hint: "What changed in each release",
    href: "/changelog",
    target: "route",
    keywords: ["release", "versions", "whats new"],
  },
  {
    id: "github",
    title: "GitHub repository",
    hint: "Source, issues, and discussions",
    href: githubRepoUrl,
    target: "blank",
    keywords: ["source", "issues", "code", "repo"],
  },
  {
    id: "llms",
    title: "For agents",
    hint: "llms.txt, the handbook as markdown",
    href: "/llms.txt",
    target: "hard",
    keywords: ["llm", "llms.txt", "ai", "markdown", "mcp"],
  },
];

/** Words the theme action answers to. */
export const THEME_KEYWORDS: readonly string[] = ["theme", "dark", "light", "mode", "appearance"];

/**
 * Lowercase words of a query, at least two characters each.
 *
 * @param query - Raw query text
 */
export function queryTokens(query: string): readonly string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}

/**
 * Whether every query word starts a word in the label or the keywords.
 *
 * @param query - Raw query text
 * @param label - Visible title
 * @param keywords - Extra words
 */
export function matchesLabel(query: string, label: string, keywords: readonly string[]): boolean {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return false;
  const words = `${label} ${keywords.join(" ")}`.toLowerCase().split(/[^a-z0-9]+/);
  return tokens.every((token) => words.some((word) => word.startsWith(token)));
}

/**
 * Fixed links that answer a query.
 *
 * @param query - Raw query text
 * @param links - Candidates
 */
export function matchLinks(query: string, links: readonly PaletteLink[]): readonly PaletteLink[] {
  return links.filter((link) => matchesLabel(query, link.title, link.keywords));
}

/** A piece of text and whether the query matched it. */
export interface HighlightPart {
  readonly text: string;
  readonly mark: boolean;
}

/**
 * Split text on the query words, so the palette can mark them.
 *
 * @param text - Text to show
 * @param query - Raw query text
 */
export function highlightParts(text: string, query: string): readonly HighlightPart[] {
  const tokens = [...new Set(queryTokens(query))].sort((a, b) => b.length - a.length);
  if (tokens.length === 0 || text.length === 0) return [{ text, mark: false }];
  const pattern = new RegExp(`(${tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text
    .split(pattern)
    .filter((part) => part.length > 0)
    .map((part) => ({ text: part, mark: tokens.includes(part.toLowerCase()) }));
}

/** Hits that share one handbook section. */
export interface ResultGroup {
  readonly section: string;
  readonly results: readonly SearchResult[];
}

/**
 * Group hits by section. Groups keep the order of their best hit, and hits
 * keep their rank inside a group.
 *
 * @param results - Hits in rank order
 */
export function groupBySection(results: readonly SearchResult[]): readonly ResultGroup[] {
  const groups = new Map<string, SearchResult[]>();
  for (const hit of results) {
    const list = groups.get(hit.section) ?? [];
    list.push(hit);
    groups.set(hit.section, list);
  }
  return [...groups].map(([section, list]) => ({ section, results: list }));
}

/**
 * Whether a hit is one error code page.
 *
 * @param hit - Search hit
 */
export function isErrorCodeHit(hit: SearchResult): boolean {
  return /^OKM\d{4}$/.test(hit.title);
}

/**
 * Hits worth listing. A query that is exactly one error code has one answer,
 * so the pages that merely mention the code are dropped.
 *
 * @param results - Hits in rank order
 */
export function relevantResults(results: readonly SearchResult[]): readonly SearchResult[] {
  const first = results[0];
  return first !== undefined && isErrorCodeHit(first) ? [first] : results;
}

/**
 * Read hits from the `/api/search` body. Anything that is not a hit is dropped.
 *
 * @param data - Parsed JSON
 */
export function parseSearchResults(data: unknown): readonly SearchResult[] {
  if (typeof data !== "object" || data === null || !("results" in data) || !Array.isArray(data.results)) return [];
  const out: SearchResult[] = [];
  for (const item of data.results as readonly unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.title !== "string" || typeof row.url !== "string") continue;
    out.push({
      title: row.title,
      url: row.url,
      markdown: typeof row.markdown === "string" ? row.markdown : "",
      summary: typeof row.summary === "string" ? row.summary : "",
      section: typeof row.section === "string" && row.section.length > 0 ? row.section : "Pages",
      chip: typeof row.chip === "string" ? row.chip : "",
    });
  }
  return out;
}

/**
 * Site path of a hit's markdown twin. The API sends an absolute production
 * URL, and the palette opens the copy on the current origin.
 *
 * @param hit - Search hit
 */
export function markdownPath(hit: SearchResult): string {
  if (hit.markdown.length === 0) return "";
  try {
    return new URL(hit.markdown).pathname;
  } catch {
    return hit.markdown;
  }
}

/** localStorage key for the recent pages. */
export const RECENT_KEY = "okm.search.recent";

/** How many recent pages the palette keeps. */
export const RECENT_LIMIT = 5;

/** A page the reader opened from the palette. */
export interface RecentPage {
  readonly title: string;
  readonly url: string;
}

/**
 * Recent pages from the stored JSON. A bad value is an empty list.
 *
 * @param raw - Stored text
 */
export function parseRecent(raw: string | null): readonly RecentPage[] {
  if (raw === null) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: RecentPage[] = [];
  for (const item of data as readonly unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.title !== "string" || typeof row.url !== "string" || !row.url.startsWith("/")) continue;
    out.push({ title: row.title, url: row.url });
  }
  return out.slice(0, RECENT_LIMIT);
}

/**
 * Put a page first, once, and keep the list short.
 *
 * @param list - Current recent pages
 * @param page - Page just opened
 */
export function pushRecent(list: readonly RecentPage[], page: RecentPage): readonly RecentPage[] {
  return [page, ...list.filter((entry) => entry.url !== page.url)].slice(0, RECENT_LIMIT);
}

/**
 * The no-JavaScript results page for a query.
 *
 * @param query - Raw query text
 */
export function searchPageHref(query: string): string {
  return `/search?q=${encodeURIComponent(query)}`;
}

/**
 * GitHub code search inside the repository, for a query the handbook misses.
 *
 * @param query - Raw query text
 */
export function repoSearchHref(query: string): string {
  return `${githubRepoUrl}/search?q=${encodeURIComponent(query)}&type=code`;
}
