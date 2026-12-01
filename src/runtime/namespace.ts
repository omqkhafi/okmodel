/**
 * The schema a catalog lives in, and the search path a client opens with.
 *
 * `okm build` writes `.okm/namespace` when `defineConfig({ namespace })` is not
 * `public`. Every statement `connect` sends is unqualified, so the connection
 * has to start in that schema. This module is on the connect path: it holds the
 * read and the quoting and nothing else.
 */

import { OkmError } from "../contracts/error.js";
import { artifactDir, readTextSync } from "./artifact-file.js";

/**
 * Namespace stored beside the catalog hash.
 *
 * A missing file means `public`.
 *
 * @param catalogDir - Directory `connect` was given, or the default `.okm`
 * @returns The schema name
 * @throws OkmError OKM1122 when the file is not one identifier
 */
export function recordedNamespace(catalogDir: string | undefined): string {
  const text = readTextSync(`${artifactDir(catalogDir)}/namespace`);
  if (text === undefined) return "public";
  const line = text.trim();
  if (line === "" || line === "public") return "public";
  if (line.includes("\0") || line.includes("\n") || line.includes("\r")) {
    throw new OkmError("OKM1122", "The catalog namespace file is not one identifier.", {
      fix: { summary: "Run okm build so .okm/namespace is the schema from defineConfig." },
    });
  }
  return line;
}

/**
 * Session search path for a new connection.
 *
 * A `searchPath` the caller passed is used as it is. Otherwise a catalog whose
 * namespace is not `public` starts in that schema, the same path
 * `okm migrate apply` sets for it. `public` sets nothing.
 *
 * @param options - `searchPath` and `catalogDir` from `connect`
 * @returns The `search_path` value, or `undefined` for the server default
 */
export function startupSearchPath(options: {
  readonly searchPath?: string | undefined;
  readonly catalogDir?: string | undefined;
}): string | undefined {
  if (options.searchPath !== undefined) return options.searchPath;
  const namespace = recordedNamespace(options.catalogDir);
  return namespace === "public" ? undefined : quoteSchema(namespace);
}

/**
 * Double-quotes a schema name.
 *
 * @param name - Schema name
 * @returns The quoted identifier
 */
export function quoteSchema(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
