/**
 * The pgvector bundle for PGlite (decision:pglite-loads-pgvector-on-demand).
 *
 * PGlite ships no `vector` bundle in `@electric-sql/pglite/contrib`. pgvector is the
 * separate package `@electric-sql/pglite-pgvector`. {@link loadPgvector} imports it only
 * when the schema declares `vector`, so a schema without the extension never reads the
 * package. The specifier is a variable so a bundler leaves the import alone and the
 * package stays an optional peer.
 */

import { OkmError } from "../../contracts/error.js";

/** The npm package that carries the pgvector wasm bundle. */
export const PGVECTOR_PACKAGE = "@electric-sql/pglite-pgvector";

/** Imports a module by specifier. A test passes its own to stand in for a missing package. */
export type ImportModule = (specifier: string) => Promise<unknown>;

/**
 * Loads the `vector` bundle.
 *
 * @param load - Module importer, `import()` when omitted
 * @returns The bundle PGlite takes under `extensions.vector`
 * @throws OkmError OKM1946 when the package is not installed
 */
// import-once: allow default importer, the specifier is a parameter
export async function loadPgvector(load: ImportModule = (name) => import(name)): Promise<unknown> {
  try {
    const bundle = ((await load(PGVECTOR_PACKAGE)) as { vector?: unknown }).vector;
    if (bundle !== undefined) return bundle;
  } catch (cause) {
    throw missing(cause);
  }
  throw missing(undefined);
}

function missing(cause: unknown): OkmError {
  return new OkmError(
    "OKM1946",
    `The schema declares the vector extension, and PGlite needs ${PGVECTOR_PACKAGE} to install it.`,
    {
      kind: "invalid",
      ...(cause === undefined ? {} : { cause }),
      fix: { summary: `Install it with bun add ${PGVECTOR_PACKAGE}.` },
    },
  );
}
