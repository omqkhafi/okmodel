/**
 * AI crawlers this site names. The proxy gives them the markdown twin and
 * `robots.txt` gives each one its own group, from this one list.
 *
 * Each token is copied from the vendor's page (read 2026-12-29):
 * - Meta: https://developers.facebook.com/docs/sharing/webmasters/web-crawlers/
 * - OpenAI: https://developers.openai.com/api/docs/bots
 * - Anthropic: https://support.claude.com/en/articles/8896518
 * - Perplexity: https://docs.perplexity.ai/guides/bots
 *
 * A search engine, a link preview, or an ads checker is not on it, so it gets
 * HTML.
 */

/** Product tokens that arrive in a `User-Agent` header. */
export const AI_CRAWLERS = [
  "meta-externalagent",
  "meta-webindexer",
  "meta-externalfetcher",
  "GPTBot",
  "ChatGPT-User",
  "OAI-SearchBot",
  "ClaudeBot",
  "Claude-User",
  "Claude-SearchBot",
  "PerplexityBot",
  "Perplexity-User",
] as const;

/**
 * Names that exist only in `robots.txt`. Google and Apple fetch with their
 * ordinary crawlers and read these to decide how the content may be used.
 */
export const ROBOTS_ONLY_AGENTS = ["Google-Extended", "Applebot-Extended"] as const;

/** One whole token, in any letter case, so `NotGPTBot` and `GPTBot-Tools` do not match. */
const CRAWLER_TOKEN = new RegExp(`(?<![\\w-])(?:${AI_CRAWLERS.join("|")})(?![\\w-])`, "i");

/**
 * Whether a `User-Agent` value names a crawler in {@link AI_CRAWLERS}.
 *
 * @param userAgent - Header value, or `null` when the request sent none
 */
export function isAiCrawler(userAgent: string | null): boolean {
  return userAgent !== null && CRAWLER_TOKEN.test(userAgent);
}
