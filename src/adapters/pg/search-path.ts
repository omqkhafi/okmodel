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

/** The key a pool carries its configured search path under; `connect` reads it to pick the client's schema. */
export const POOL_SEARCH_PATH = Symbol.for("okmodel.poolSearchPath");

/**
 * Records the search path a pool was opened with on the pool itself.
 *
 * `connect` names every table with its schema. A pool opened with a
 * `searchPath` and passed to `connect` has no recorded namespace, so the
 * client reads the first schema of this path instead.
 *
 * @param pool - The opened pool
 * @param searchPath - The pool's `searchPath`, when it had one
 * @returns The same pool
 */
export function stampSearchPath<T extends object>(pool: T, searchPath: string | undefined): T {
  if (searchPath !== undefined)
    Object.defineProperty(pool, POOL_SEARCH_PATH, { value: searchPath, enumerable: true });
  return pool;
}
