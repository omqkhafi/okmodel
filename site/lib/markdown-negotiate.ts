/**
 * Which form of a page a request gets, and the map from an HTML handbook URL
 * to its markdown twin.
 */

import { isMarkdownPreferred } from "fumadocs-core/negotiation";

import { isAiCrawler } from "./ai-crawlers";
import { docsPageExists } from "./handbook-pages";

/**
 * Why a request gets markdown: its `Accept` prefers it, or it is an AI crawler
 * that did not ask for HTML. `undefined` is HTML.
 */
export type MarkdownReason = "accept" | "crawler" | undefined;

/**
 * The one decision between markdown and HTML, for every path.
 *
 * An AI crawler sends a wildcard `Accept` or none, and gets markdown. No vendor
 * documents an `Accept` that names `text/html` as its crawler's default, so a
 * crawler that names it without markdown asked for HTML and gets it.
 *
 * @param request - Incoming request (needs `Accept` and `User-Agent`)
 */
export function markdownReason(request: Request): MarkdownReason {
  if (isMarkdownPreferred(request)) return "accept";
  if (!isAiCrawler(request.headers.get("user-agent"))) return undefined;
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  if (accept.includes("text/html") && !accept.includes("text/markdown")) return undefined;
  return "crawler";
}

/** Result of inspecting one request for markdown negotiation. */
export type MarkdownAction =
  | { readonly kind: "rewrite"; readonly pathname: string }
  | { readonly kind: "not-found" }
  | { readonly kind: "pass" };

/**
 * Markdown twin for an HTML handbook path, or `undefined` when this URL is not
 * a negotiated HTML page. Unknown `/docs/*` paths return `undefined` so the
 * proxy can answer with a markdown 404 instead of rewriting into a static
 * twin that would throw `NoFallbackError` under `dynamicParams = false`.
 *
 * @param pathname - Request pathname (no query)
 */
export function markdownTwinPath(pathname: string): string | undefined {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;

  if (path === "/") return "/llms.mdx/home";
  if (path === "/changelog") return "/llms.mdx/releases";
  if (path.startsWith("/changelog/")) {
    const rest = path.slice("/changelog/".length);
    if (rest.length === 0) return "/llms.mdx/releases";
    return `/llms.mdx/releases/${rest}`;
  }

  if (path === "/docs" || path.startsWith("/docs/")) {
    if (!docsPageExists(path)) return undefined;
    return handbookMarkdownTwin(path);
  }

  return undefined;
}

/**
 * Markdown twin for a handbook HTML path.
 *
 * @param path - Absolute docs path without a trailing slash or hash
 */
function handbookMarkdownTwin(path: string): string {
  if (path === "/docs") return "/llms.mdx/docs/index.md";
  const rest = path.slice("/docs/".length);
  if (rest.length === 0) return "/llms.mdx/docs/index.md";
  return `/llms.mdx/docs/${rest}.md`;
}

/**
 * Paths that already have a single representation — do not 404 them when
 * the request gets markdown.
 *
 * @param pathname - Request pathname
 */
export function isUnnegotiatedPath(pathname: string): boolean {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (path.startsWith("/_next")) return true;
  if (path.startsWith("/api/")) return true;
  if (path.startsWith("/og/")) return true;
  if (path.startsWith("/llms")) return true;
  if (path === "/json" || path.startsWith("/json/")) return true;
  if (path === "/sitemap.xml" || path === "/robots.txt") return true;
  if (path === "/icon.svg" || path === "/favicon.ico") return true;
  return false;
}

/**
 * Decide whether this request should be rewritten, 404'd as markdown, or left
 * to the App Router.
 *
 * @param request - Incoming request (needs `url`, `Accept`, and `User-Agent`)
 */
export function markdownNegotiation(request: Request): MarkdownAction {
  if (markdownReason(request) === undefined) return { kind: "pass" };
  const pathname = new URL(request.url).pathname;
  const twin = markdownTwinPath(pathname);
  if (twin !== undefined) return { kind: "rewrite", pathname: twin };
  if (isUnnegotiatedPath(pathname)) return { kind: "pass" };
  return { kind: "not-found" };
}
