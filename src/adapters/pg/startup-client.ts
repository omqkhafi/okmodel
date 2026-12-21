/**
 * The startup message of node-postgres and Neon WebSocket connections.
 *
 * Both drivers read connection parameters from `getStartupConf()`. A subclass
 * adds what OKM needs on the wire:
 *
 * - `DateStyle=ISO` as a real startup key. Never `SET` (it leaks to other
 *   clients behind a transaction pooler) and never `options` (PgBouncer
 *   refuses `-c` there).
 * - The session `search_path`, merged into `options`. A URL `?options=` would
 *   otherwise replace the config `options` and drop the path silently.
 *
 * `IntervalStyle` and `extra_float_digits` are not pinned: PgBouncer refuses
 * them as startup keys, so `connect()` checks them instead.
 */

import { searchPathOptions } from "./search-path.js";

/** The slice of a driver client this subclass touches. */
type StartupData = Record<string, string>;

/**
 * Joins two `options` texts. The later `-c` wins on the server.
 *
 * @param url - `options` the connection URL carried, if any
 * @param ours - `options` OKM adds
 * @returns One `options` text
 */
export function mergeOptions(url: string | undefined, ours: string | undefined): string {
  return [url, ours].filter((part) => part !== undefined && part !== "").join(" ");
}

/**
 * A client class whose startup message pins DateStyle and merges the search path.
 *
 * @param Base - `pg.Client` or the Neon `Client`
 * @param searchPath - Session search path, if the config has one
 * @returns A subclass to pass as `Pool({ Client })` or to construct directly
 */
export function startupClient<T extends abstract new (...args: never[]) => object>(
  Base: T,
  searchPath?: string,
): T {
  const ours = searchPath === undefined ? undefined : searchPathOptions(searchPath);
  // The drivers' typings do not declare `getStartupConf`, so the base is viewed through the slice that does.
  const Parent = Base as unknown as new (...args: any[]) => { getStartupConf(): StartupData };
  class Pinned extends Parent {
    override getStartupConf(): StartupData {
      const data = super.getStartupConf();
      data["DateStyle"] = "ISO";
      const options = mergeOptions(data["options"], ours);
      if (options !== "") data["options"] = options;
      return data;
    }
  }
  return Pinned as unknown as T;
}
