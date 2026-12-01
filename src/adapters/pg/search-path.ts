/**
 * The `options` startup parameter that carries a session search path.
 *
 * node-postgres and the Neon WebSocket driver have no `search_path` field, so
 * the path goes in `options` as `-c search_path=...`. The server splits that
 * text at white space and reads a backslash as an escape, so a space inside a
 * list such as `"alpha", public` has to be escaped or the second item becomes
 * a stray argument.
 *
 * @param searchPath - `search_path` value
 * @returns The `options` text
 */
export function searchPathOptions(searchPath: string): string {
  return `-c search_path=${searchPath.replace(/[\\\s]/g, "\\$&")}`;
}
