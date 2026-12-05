/**
 * Reads of the npm registry that the release scripts share.
 *
 * Each read sends `cache-control: no-cache`. A status the script does not
 * expect throws, so a caller fails closed instead of guessing.
 */

/** npm package this repository publishes. */
export const PACKAGE_NAME = "okmodel";

/**
 * Reads one registry URL.
 *
 * @param url - Registry URL
 * @returns The status and body text
 */
async function registryGet(
  url: string,
): Promise<{ readonly status: number; readonly text: string }> {
  const response = await fetch(url, {
    headers: { "cache-control": "no-cache", accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, text: await response.text() };
}

/**
 * Whether the registry has `okmodel@version`.
 *
 * @param version - Version to look up
 * @returns True on 200, false on 404
 * @throws On any other answer
 */
export async function versionOnNpm(version: string): Promise<boolean> {
  const url = `https://registry.npmjs.org/${PACKAGE_NAME}/${version}`;
  const { status, text } = await registryGet(url);
  if (status === 200) return true;
  if (status === 404) return false;
  throw new Error(`GET ${url} returned ${String(status)}\n${text.slice(0, 200)}`);
}

/**
 * The registry's `latest` dist-tag.
 *
 * @returns The version, or undefined when the package has no `latest`
 * @throws On any answer that is not a dist-tags document
 */
export async function latestOnNpm(): Promise<string | undefined> {
  const url = `https://registry.npmjs.org/-/package/${PACKAGE_NAME}/dist-tags`;
  const { status, text } = await registryGet(url);
  if (status === 404) return undefined;
  if (status !== 200)
    throw new Error(`GET ${url} returned ${String(status)}\n${text.slice(0, 200)}`);
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) throw new Error(`${url} is not an object`);
  const latest = (parsed as Record<string, unknown>).latest;
  return typeof latest === "string" && latest.length > 0 ? latest : undefined;
}
