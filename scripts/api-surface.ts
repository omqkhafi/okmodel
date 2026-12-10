/**
 * Export names of a public entry, for the API snapshot.
 *
 * The snapshot lists every name. A new export fails the test until the
 * snapshot records its classification.
 */

import { readFileSync } from "node:fs";

/** One published subpath and the source file that is its entry. */
export const API_ENTRIES = [
  { subpath: "okmodel", file: "src/contracts/index.ts" },
  { subpath: "okmodel/calls", file: "src/contracts/calls.ts" },
  { subpath: "okmodel/internal", file: "src/dialects/internal.ts" },
  { subpath: "okmodel/ids", file: "src/runtime/ids/index.ts" },
  { subpath: "okmodel/safety", file: "src/runtime/safety/index.ts" },
  { subpath: "okmodel/traits", file: "src/runtime/traits/index.ts" },
  { subpath: "okmodel/tenancy", file: "src/runtime/tenancy/index.ts" },
  { subpath: "okmodel/session", file: "src/runtime/session/index.ts" },
  { subpath: "okmodel/session/role", file: "src/runtime/session/role.ts" },
  { subpath: "okmodel/policy", file: "src/dialects/pg/policy.ts" },
  { subpath: "okmodel/testing", file: "src/tooling/testing/index.ts" },
  { subpath: "okmodel/validate", file: "src/runtime/validate/index.ts" },
  { subpath: "okmodel/otel", file: "src/runtime/otel.ts" },
  { subpath: "okmodel/observe", file: "src/runtime/observe.ts" },
  { subpath: "okmodel/warnings", file: "src/runtime/warnings/index.ts" },
  { subpath: "okmodel/ext", file: "src/dialects/pg/ext/index.ts" },
  { subpath: "okmodel/fn", file: "src/dialects/pg/fn/index.ts" },
  { subpath: "okmodel/view", file: "src/dialects/pg/view/index.ts" },
  { subpath: "okmodel/expr", file: "src/dialects/pg/expr/index.ts" },
  { subpath: "okmodel/seq", file: "src/dialects/pg/seq/index.ts" },
  { subpath: "okmodel/pg/citext", file: "src/dialects/pg/ext/citext.ts" },
  { subpath: "okmodel/pg/pg_trgm", file: "src/dialects/pg/ext/pg-trgm.ts" },
  { subpath: "okmodel/pg/pgvector", file: "src/dialects/pg/ext/pgvector.ts" },
  { subpath: "okmodel/pg/unaccent", file: "src/dialects/pg/ext/unaccent.ts" },
  { subpath: "okmodel/pg/hstore", file: "src/dialects/pg/ext/hstore.ts" },
  { subpath: "okmodel/pg/ltree", file: "src/dialects/pg/ext/ltree.ts" },
  { subpath: "okmodel/pg/btree_gist", file: "src/dialects/pg/ext/btree-gist.ts" },
  { subpath: "okmodel/pg/btree_gin", file: "src/dialects/pg/ext/btree-gin.ts" },
  { subpath: "okmodel/pg/fuzzystrmatch", file: "src/dialects/pg/ext/fuzzystrmatch.ts" },
  { subpath: "okmodel/pg/pgcrypto", file: "src/dialects/pg/ext/pgcrypto.ts" },
  { subpath: "okmodel/pg", file: "src/dialects/pg/index.ts" },
  { subpath: "okmodel/pg/catalog", file: "src/dialects/pg/catalog-arm.ts" },
  { subpath: "okmodel/pg/watch", file: "src/runtime/pg/watch.ts" },
  { subpath: "okmodel/pg/listen", file: "src/runtime/pg/listen.ts" },
  { subpath: "okmodel/pg/partition", file: "src/dialects/pg/partition.ts" },
  { subpath: "okmodel/pg/composite", file: "src/dialects/pg/composite.ts" },
  { subpath: "okmodel/pg/range", file: "src/dialects/pg/range-type.ts" },
  { subpath: "okmodel/pg/topology", file: "src/runtime/pg/topology.ts" },
  { subpath: "okmodel/pg/named", file: "src/runtime/pg/named.ts" },
  { subpath: "okmodel/pg/lock", file: "src/runtime/pg/lock.ts" },
  { subpath: "okmodel/event", file: "src/dialects/pg/event/index.ts" },
  { subpath: "okmodel/pg/postgresjs", file: "src/runtime/pg/postgresjs.ts" },
  { subpath: "okmodel/pg/pglite", file: "src/runtime/pg/pglite.ts" },
  { subpath: "okmodel/pg/pg", file: "src/runtime/pg/pg.ts" },
  { subpath: "okmodel/pg/bun", file: "src/runtime/pg/bun.ts" },
  { subpath: "okmodel/pg/neon", file: "src/runtime/pg/neon.ts" },
  { subpath: "okmodel/migrate", file: "src/tooling/migrate/index.ts" },
] as const;

/** How stable an export is. */
export type ApiKind = "stable" | "experimental" | "internal";

/** One classified export. */
export type ApiExport = {
  readonly name: string;
  readonly kind: ApiKind;
};

/**
 * Names a source entry exports, including types.
 *
 * @param source - TypeScript source of one entry
 * @returns Sorted export names
 */
export function exportNames(source: string): readonly string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const names = new Set<string>();
  for (const match of stripped.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}/g)) {
    const body = match[1] ?? "";
    for (const part of body.split(",")) {
      const cleaned = part.replace(/\btype\b/g, "").trim();
      if (cleaned.length === 0) continue;
      const sides = cleaned.split(/\s+as\s+/);
      const name = (sides[1] ?? sides[0])?.trim();
      if (name !== undefined && name.length > 0) names.add(name);
    }
  }
  for (const match of stripped.matchAll(/export\s+\*\s+as\s+(\w+)/g)) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  for (const match of stripped.matchAll(
    /export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+(\w+)/g,
  )) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  return [...names].sort();
}

/**
 * Classifies one export.
 *
 * `okmodel/internal` is entirely internal. A public subpath is stable.
 * `domain` is experimental.
 *
 * @param subpath - Package subpath
 * @param name - Export name
 * @returns The classification
 */
export function classifyExport(subpath: string, name: string): ApiKind {
  if (subpath === "okmodel/internal") return "internal";
  if (subpath === "okmodel/pg" && name === "domain") return "experimental";
  if (subpath === "okmodel/otel") return "experimental";
  if (subpath === "okmodel/observe") return "experimental";
  if (subpath === "okmodel/warnings") return "experimental";
  return "stable";
}

/**
 * Reads and classifies one entry.
 *
 * @param source - Entry source
 * @param subpath - Package subpath
 * @returns Exports in name order
 */
export function classifyEntry(source: string, subpath: string): readonly ApiExport[] {
  return exportNames(source).map((name) => ({ name, kind: classifyExport(subpath, name) }));
}

/**
 * Reads an entry file from disk.
 *
 * @param path - Absolute path
 * @returns The source
 */
export function readEntry(path: string): string {
  return readFileSync(path, "utf8");
}
