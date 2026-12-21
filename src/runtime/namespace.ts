/**
 * The schema a catalog lives in, and the search path a client opens with.
 *
 * `okm build` writes `.okm/namespace` when `defineConfig({ namespace })` is not
 * `public`, and `.okm/externals` when a table lives in another schema. Every
 * statement `connect` sends names its schema, so the search path no longer
 * decides which table a call reads. The connection still starts in the catalog
 * schema for raw SQL and hand-written functions. This module is on the connect
 * path: it holds the read and the quoting and nothing else.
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
 * First schema of a `search_path` setting, as Postgres reads it.
 *
 * A quoted name keeps its case and its doubled quotes. An unquoted name is
 * folded to lower case. `"$user"` is not a schema this module can name.
 *
 * @param path - A comma-separated `search_path` value
 * @returns The first schema name, or `undefined` when the list is empty or starts at `$user`
 */
export function firstSchema(path: string): string | undefined {
  const text = path.trimStart();
  if (text.startsWith('"')) {
    let name = "";
    for (let at = 1; at < text.length; at += 1) {
      const char = text.charAt(at);
      if (char !== '"') {
        name += char;
      } else if (text.charAt(at + 1) === '"') {
        name += '"';
        at += 1;
      } else {
        return name === "$user" ? undefined : name;
      }
    }
    return undefined;
  }
  const name = /^[^,\s]*/.exec(text)?.[0] ?? "";
  return name === "" || name === "$user" ? undefined : name.toLowerCase();
}

/**
 * The schema a client's tables live in.
 *
 * The recorded catalog namespace wins. A build that recorded none (`public`) and a client that
 * was given a `searchPath` place the tables in the first schema of that path, which is where an
 * unqualified statement used to land. Statements name it either way.
 *
 * @param catalogDir - Directory `connect` was given, or the default `.okm`
 * @param searchPath - The `searchPath` option of `connect`, when it was a string
 * @returns The schema name
 */
export function clientNamespace(catalogDir: string | undefined, searchPath: unknown): string {
  const recorded = recordedNamespace(catalogDir);
  if (recorded !== "public" || typeof searchPath !== "string") return recorded;
  return firstSchema(searchPath) ?? "public";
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

/**
 * The one order `okm_history` is read in.
 *
 * Migrations apply in file order, which is id order. A `provisioned@<id>` or
 * `baselined@<id>` mark stands for the migration `<id>`, so it sorts where
 * that id sorts. Ordering by the raw id put the mark after every numbered
 * file, which read a database as behind a release it had provisioned.
 * Startup (`connect`) and `okm migrate status` both use this clause.
 */
export const historyOrder =
  "order by regexp_replace(migration_id, '^(provisioned|baselined)@', ''), step_index, migration_id";
