/**
 * AI crawlers get the markdown twin. Search engines, link previews, and
 * browsers get HTML.
 */

import { expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { GET as markdownNotFound } from "../app/api/markdown-not-found/[[...path]]/route";
import { proxy } from "../proxy";
import { AI_CRAWLERS, isAiCrawler } from "./ai-crawlers";

const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/**
 * One `User-Agent` per crawler on the list. Meta, OpenAI, and Perplexity
 * publish the string. Anthropic publishes only the token.
 */
const CRAWLER_AGENTS: Record<(typeof AI_CRAWLERS)[number], string> = {
  "meta-externalagent": "meta-externalagent/1.1 (+/documentation/sharing/webmasters/web-crawlers)",
  "meta-webindexer": "meta-webindexer/1.1",
  "meta-externalfetcher": "meta-externalfetcher/1.1",
  GPTBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.4; +https://openai.com/gptbot",
  "ChatGPT-User":
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  "OAI-SearchBot":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot",
  ClaudeBot: "ClaudeBot",
  "Claude-User": "Claude-User",
  "Claude-SearchBot": "Claude-SearchBot",
  PerplexityBot: "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  "Perplexity-User": "Mozilla/5.0 (compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
};

/** Clients that get HTML. */
const HTML_AGENTS: readonly string[] = [
  CHROME,
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
  "DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)",
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  "Twitterbot/1.0",
  "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
  "LinkedInBot/1.0",
  "curl/8.5.0",
];

/** Path, markdown target, HTML target. `next` is the App Router. */
const PATHS: readonly (readonly [string, string, string])[] = [
  ["/docs/schema/tables", "/llms.mdx/docs/schema/tables.md", "next"],
  ["/", "/llms.mdx/home", "next"],
  ["/changelog/0.12", "/llms.mdx/releases/0.12", "next"],
  ["/docs/reference/errors/OKM1101", "/api/error-code/OKM1101", "308"],
  ["/docs/schema/tabels", "/api/markdown-not-found/docs/schema/tabels", "/missing/docs/schema/tabels"],
  ["/nope", "/api/markdown-not-found/nope", "/missing/nope"],
];

test("each AI crawler gets the twin, with a wildcard Accept and with none", () => {
  expect(Object.keys(CRAWLER_AGENTS).sort()).toEqual([...AI_CRAWLERS].sort());
  for (const agent of Object.values(CRAWLER_AGENTS)) {
    for (const accept of ["*/*", undefined]) {
      for (const [path, markdown] of PATHS) {
        const response = visit(path, agent, accept);
        expect(outcome(response), `${agent} ${path}`).toBe(markdown);
        expect(response.headers.get("vary"), `${agent} ${path}`).toBe("Accept, User-Agent");
      }
    }
  }
});

test("search engines, link previews, and browsers get HTML", () => {
  for (const agent of HTML_AGENTS) {
    for (const accept of ["*/*", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"]) {
      for (const [path, , html] of PATHS) {
        expect(outcome(visit(path, agent, accept)), `${agent} ${path}`).toBe(html);
      }
    }
  }
});

test("a page's HTML does not vary on the user agent, and a redirect does", () => {
  expect(visit("/docs/schema/tables", CHROME, "*/*").headers.get("vary")).toBe("Accept");
  expect(visit("/docs/reference/errors/OKM1101", CHROME, "*/*").headers.get("vary")).toBe("Accept, User-Agent");
  expect(visit("/docs/schema/tables", CHROME, "text/markdown").headers.get("vary")).toBe("Accept");
});

test("a crawler whose Accept names HTML and not markdown gets HTML", () => {
  const agent = CRAWLER_AGENTS.GPTBot;
  expect(outcome(visit("/docs/schema/tables", agent, "text/html,*/*;q=0.8"))).toBe("next");
  expect(outcome(visit("/docs/schema/tables", agent, "text/html, text/markdown;q=0.9"))).toBe(
    "/llms.mdx/docs/schema/tables.md",
  );
});

test("a path with one form is the same for a crawler and for a browser", () => {
  for (const path of [
    "/search",
    "/sitemap.xml",
    "/webmcp.js",
    "/schemas/cli-1/doctor.json",
    "/.well-known/agent-skills/index.json",
  ]) {
    for (const agent of [CRAWLER_AGENTS.ClaudeBot, CHROME]) {
      expect(outcome(visit(path, agent, "*/*")), `${agent} ${path}`).toBe("next");
    }
    expect(outcome(visit(path, CHROME, "text/markdown")), path).toBe("next");
  }
});

test("the markdown 404 names the path and the closest pages", async () => {
  const response = await markdownNotFound(new Request("http://localhost/"), {
    params: Promise.resolve({ path: ["docs", "schema", "tabels"] }),
  });
  expect(response.status).toBe(404);
  const body = await response.text();
  expect(body).toContain("No page matched `/docs/schema/tabels`.");
  expect(body).toContain("## Nearby pages");
});

test("a crawler name is a whole token in any letter case", () => {
  expect(isAiCrawler("gptbot/2.0")).toBe(true);
  expect(isAiCrawler("NotGPTBot/1.0")).toBe(false);
  expect(isAiCrawler("ClaudeBot-Checker/1.0")).toBe(false);
  expect(isAiCrawler("Applebot-Extended")).toBe(false);
  expect(isAiCrawler("Google-Extended")).toBe(false);
  expect(isAiCrawler(null)).toBe(false);
});

/**
 * Send one request through the proxy.
 *
 * @param path - Request path
 * @param agent - `User-Agent`
 * @param accept - `Accept`, or `undefined` to send none
 */
function visit(path: string, agent: string, accept: string | undefined): Response {
  const headers = new Headers({ "User-Agent": agent });
  if (accept !== undefined) headers.set("Accept", accept);
  return proxy(new NextRequest(`http://localhost${path}`, { headers }));
}

/**
 * Where the proxy sent the request: a rewrite path, a redirect status, or
 * `next` for the App Router.
 *
 * @param response - Proxy response
 */
function outcome(response: Response): string {
  const rewrite = response.headers.get("x-middleware-rewrite");
  if (rewrite !== null) return new URL(rewrite).pathname;
  return response.headers.get("x-middleware-next") === "1" ? "next" : String(response.status);
}
