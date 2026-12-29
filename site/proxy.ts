/**
 * Request-time markdown negotiation. `output: "export"` cannot run this file,
 * so production is a Next.js server (Vercel) rather than a static `out/` tree.
 */

import { isChromeInspectorProbe } from "@/lib/chrome-inspector";
import { CLI_SCHEMA_PATH } from "@/lib/cli-schema-path";
import { DISCOVERY_LINK, markdownAlternateLink } from "@/lib/discovery-links";
import { isDocsRedirect } from "@/lib/docs-redirects";
import { errorCodeBrowserRedirect, errorCodeRewrite } from "@/lib/error-code-path";
import { docsPageExists } from "@/lib/handbook-pages";
import { markdownNegotiation, markdownReason, markdownTwinPath } from "@/lib/markdown-negotiate";
import { VARY_ACCEPT, VARY_ACCEPT_AND_AGENT } from "@/lib/markdown-response";
import { buildRobotsTxt } from "@/lib/robots-txt";
import { type NextRequest, NextResponse } from "next/server";

/**
 * When {@link markdownReason} says markdown (`Accept` prefers it, or the client
 * is an AI crawler), rewrite handbook URLs to their twins and 404 unknown paths
 * with a markdown body. A browser request for one known error code redirects to
 * that code's anchor on the Errors page.
 *
 * `Vary` names what selected the form. Markdown chosen by the user agent says
 * `Accept, User-Agent`, so a cache does not hand it to a browser or a search
 * engine. A page's HTML never says `User-Agent`: that would split its cache
 * entry once per browser version. It does not need to. Vercel runs this proxy
 * before its cache and sends HTML with `max-age=0, must-revalidate`, so a cache
 * behind it asks again and the form is decided here each time. Next replaces
 * the `Vary: Accept` set here on a prerendered page with its own.
 *
 * Chrome / Cursor DevTools probe this origin as CDP (`GET /json/version`);
 * answer 204 so those probes never paint as handbook 404s.
 *
 * @param request - Incoming request
 */
export function proxy(request: NextRequest): NextResponse | Response {
  if (isChromeInspectorProbe(request.method, request.nextUrl.pathname)) {
    return new NextResponse(null, { status: 204 });
  }

  if (request.nextUrl.pathname === "/robots.txt") {
    return new NextResponse(buildRobotsTxt(), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Link: DISCOVERY_LINK,
      },
    });
  }

  const reason = markdownReason(request);
  const vary = reason === "crawler" ? VARY_ACCEPT_AND_AGENT : VARY_ACCEPT;
  const code = errorCodeRewrite(request.nextUrl.pathname, reason !== undefined);
  if (code !== undefined) {
    const url = request.nextUrl.clone();
    // A query string on a proxy rewrite does not reach the route handler.
    url.pathname = `/api/error-code/${code}`;
    url.search = "";
    const response = NextResponse.rewrite(url);
    response.headers.set("Vary", vary);
    return response;
  }

  if (reason === undefined) {
    const anchor = errorCodeBrowserRedirect(request.nextUrl.pathname);
    if (anchor !== undefined) {
      const location = new URL(anchor, request.nextUrl.origin);
      const response = new NextResponse(null, { status: 308 });
      response.headers.set("Location", location.href);
      // Not a cached page, so naming the user agent here splits nothing.
      response.headers.set("Vary", VARY_ACCEPT_AND_AGENT);
      return response;
    }
  }

  const action = markdownNegotiation(request);
  if (action.kind !== "rewrite") {
    // A served path with no twin, such as `/search` or a JSON Schema document,
    // has one form for every client.
    if (isServedHtmlPath(request.nextUrl.pathname)) return passThrough(request);
    const url = request.nextUrl.clone();
    const target = action.kind === "not-found" ? "/api/markdown-not-found" : "/missing";
    url.pathname = `${target}${request.nextUrl.pathname}`;
    url.search = "";
    const response = NextResponse.rewrite(url);
    response.headers.set("Vary", vary);
    return response;
  }

  const url = request.nextUrl.clone();
  url.pathname = action.pathname;
  const response = NextResponse.rewrite(url);
  stampAlternate(response, request.nextUrl.pathname, vary);
  return response;
}

/**
 * Paths the App Router serves. Anything else is rewritten to the suggestion
 * 404. `/docs` is checked against the bundled page list. `/docs-run` is the
 * compiled example runner. `/schemas/cli-1` is the packaged JSON Schema files.
 *
 * @param pathname - Request pathname
 */
function isServedHtmlPath(pathname: string): boolean {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (
    path === "/" ||
    path === "/search" ||
    path === "/changelog" ||
    path === "/sitemap.xml" ||
    path === "/robots.txt" ||
    path === "/webmcp.js" ||
    path === "/icon.svg" ||
    path === "/favicon.ico" ||
    path === "/missing"
  ) {
    return true;
  }
  if (path.startsWith("/changelog/") || path.startsWith("/.well-known/") || path.startsWith("/missing")) return true;
  // The example runner's worker, chunks, and PGlite files are static assets.
  if (path.startsWith("/docs-run/")) return true;
  // The packaged `okm.cli/1` JSON Schema documents, at the host each `$id` names.
  if (path.startsWith(`${CLI_SCHEMA_PATH}/`)) return true;
  if (isDocsRedirect(path)) return true;
  if (path === "/docs" || path.startsWith("/docs/")) return docsPageExists(path);
  return false;
}

/**
 * Continue to the App Router.
 *
 * @param request - Incoming request
 */
function passThrough(request: NextRequest): NextResponse {
  const response = NextResponse.next();
  stampAlternate(response, request.nextUrl.pathname, VARY_ACCEPT);
  return response;
}

/**
 * Advertise this URL's markdown twin. Site-wide discovery links are set in
 * `next.config.ts` so JSON routes get them too.
 *
 * @param response - Outgoing response
 * @param pathname - Request pathname
 * @param vary - `Vary` for a path that has a twin
 */
function stampAlternate(response: NextResponse, pathname: string, vary: string): void {
  response.headers.append("Link", DISCOVERY_LINK);
  const alternate = markdownAlternateLink(pathname);
  if (alternate === undefined) return;
  response.headers.append("Link", alternate);
  if (markdownTwinPath(pathname) !== undefined) response.headers.set("Vary", vary);
}

export const config = {
  matcher: [
    "/((?!api|_next/static|_next/image|og/|llms|docs-run/|icon\\.svg|favicon.ico|.*\\.png$|.*\\.svg$|.*\\.woff2$).*)",
  ],
};
