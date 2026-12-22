/**
 * URL signals that a target is a pooler.
 *
 * This is the check `detectPooler` and `watch` share, and the session URL
 * `watch` derives for a pooler with a published rule. It does not open a
 * client. A quiet URL is not proof of a direct connection.
 */

/** Which part of the URL said the target is pooled. */
type PoolerUrlSignal = "host" | "port" | "parameter";

/**
 * Reads host, port, and `pgbouncer=true` from a Postgres URL.
 *
 * A host that contains `-pooler`, `.pooler.supabase.com`, `pooler`, or
 * `pgbouncer` is pooled. Ports 6543 and 6432 are pooled. An unparseable URL
 * is not a signal.
 *
 * @param url - Target URL
 * @returns The signal, or `undefined` when the URL is quiet or not a URL
 */
export function poolerUrlSignal(
  url: string,
): { readonly signal: PoolerUrlSignal; readonly detail: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (host.includes("-pooler")) return { signal: "host", detail: "the host name contains -pooler" };
  if (host.includes(".pooler.supabase.com")) {
    return { signal: "host", detail: "the host name contains .pooler.supabase.com" };
  }
  if (host.includes("pooler") || host.includes("pgbouncer")) {
    return { signal: "host", detail: "a pooler host" };
  }
  const port = parsed.port.length > 0 ? parsed.port : "5432";
  if (port === "6543" || port === "6432") {
    return { signal: "port", detail: "the port (6543 or 6432)" };
  }
  if (parsed.searchParams.get("pgbouncer") === "true") {
    return { signal: "parameter", detail: "the pgbouncer=true parameter" };
  }
  return undefined;
}

/**
 * The session URL behind a pooler whose rule is published.
 *
 * Neon: the direct host is the pooled host without `-pooler` on the endpoint id.
 * Supabase: on the Supavisor host, port 6543 is transaction mode and 5432 is
 * session mode. Everything else in the URL is kept as written: user, password,
 * database, and query. See decision:listen-url-is-derived-for-known-poolers.
 *
 * @param url - Pooled URL
 * @returns The session URL, or `undefined` when neither rule matches
 */
export function sessionUrlFor(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") return undefined;
  const host = parsed.hostname.toLowerCase();
  const neon = host.endsWith(".neon.tech") && host.split(".")[0]!.endsWith("-pooler");
  const supabase = host.endsWith(".pooler.supabase.com") && parsed.port === "6543";
  if (!neon && !supabase) return undefined;
  // Only the host and port are rewritten, so the password keeps its own encoding.
  const head = /^[^:]+:\/\/(?:[^/?#]*@)?[^/?#@]*/.exec(url)?.[0];
  if (head === undefined) return undefined;
  const start = Math.max(head.lastIndexOf("@"), head.indexOf("//") + 1) + 1;
  const address = head.slice(start);
  const next = neon ? address.replace(/-pooler(?=\.)/i, "") : address.replace(/:6543$/, ":5432");
  return `${head.slice(0, start)}${next}${url.slice(head.length)}`;
}
