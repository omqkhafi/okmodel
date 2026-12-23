/**
 * Startup catalog check.
 *
 * The fast path compares two hashes and returns. History and
 * `.okm/catalog.json` load only when those hashes differ. A hash read from
 * `catalog.hash` requires that JSON file; a missing file or a hash that does
 * not match is OKM1027. Concurrent loads share one parse.
 */

import { catalogFileText } from "../contracts/catalog/document.js";
import type { Catalog } from "../contracts/catalog/types.js";
import type { DriverPool, ExecuteOptions } from "../contracts/driver.js";
import { OkmError } from "../contracts/error.js";
import { compileInputOf } from "../dialects/pg/constraint-index.js";
import type { QuerySchema } from "../dialects/pg/model.js";
import { artifactDir, readText } from "./artifact-file.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let catalogCacheModule: Promise<typeof import("./catalog-cache.js")> | undefined;
let documentModule: Promise<typeof import("../contracts/catalog/document.js")> | undefined;
let driftDetailModule: Promise<typeof import("./drift-detail.js")> | undefined;
let generatedPrintModule: Promise<typeof import("../dialects/pg/generated-print.js")> | undefined;
let placeCatalogModule: Promise<typeof import("../dialects/pg/place-catalog.js")> | undefined;
let catalogCompileModule: Promise<typeof import("../dialects/pg/catalog-compile.js")> | undefined;

export { artifactDir } from "./artifact-file.js";

/** Build artifact `okm build` wrote. */
export type CatalogArtifact = {
  readonly text: string;
  readonly hash: string;
};

/**
 * Compares the code's catalog hash with the hash already read from `okm_meta`.
 *
 * Equal hashes return without reading history. A difference loads the
 * compatibility check.
 *
 * @param pool - The pool `connect` is checking
 * @param schema - The caller's schema. Its catalog is read only when no artifact hash is available
 * @param recordedHash - Hash from the startup query
 * @param source - Optional build artifact, or a directory that contains one
 * @param options - Cancellation and deadline for the history query
 * @param namespace - Schema that stores `okm_history`. `public` stays unqualified. A hash taken
 *   from `schema()` places the catalog there, when a table sets its own `namespace`
 */
export async function assertCompatible(
  pool: DriverPool,
  schema: QuerySchema,
  recordedHash: string,
  source: {
    readonly catalog?: CatalogArtifact | undefined;
    readonly catalogDir?: string | undefined;
  },
  options: ExecuteOptions | undefined,
  namespace = "public",
): Promise<void> {
  const code = await codeHash(schema, source, namespace);
  if (code.hash === recordedHash) return;
  const { loadOnce } = await (catalogCacheModule ??= import("./catalog-cache.js"));
  if (code.artifact !== undefined) {
    const artifact = code.artifact;
    await loadOnce(`text\0${artifact.hash}`, async () => {
      const { loadTrustedCatalog } = await (documentModule ??=
        import("../contracts/catalog/document.js"));
      loadTrustedCatalog(artifact.text, artifact.hash);
    });
  } else if (code.fromFile) {
    const dir = artifactDir(source.catalogDir);
    await loadOnce(`file\0${dir}\0${code.hash}`, async () => {
      const text = await readText(`${dir}/catalog.json`);
      if (text === undefined) {
        throw new OkmError("OKM1027", `${dir}/catalog.json is missing.`, {
          fix: {
            summary:
              "Run okm build so catalog.json matches catalog.hash. connect does not rebuild the catalog from the schema.",
          },
        });
      }
      const { loadTrustedCatalog } = await (documentModule ??=
        import("../contracts/catalog/document.js"));
      loadTrustedCatalog(text, code.hash);
    });
  }
  const { assertDrift } = await (driftDetailModule ??= import("./drift-detail.js"));
  await assertDrift(pool, code.hash, recordedHash, options, namespace);
}

async function codeHash(
  schema: QuerySchema,
  source: {
    readonly catalog?: CatalogArtifact | undefined;
    readonly catalogDir?: string | undefined;
  },
  namespace: string,
): Promise<{
  readonly hash: string;
  readonly artifact?: CatalogArtifact;
  /** True when the hash came from `catalog.hash`, so the JSON file is required on a mismatch. */
  readonly fromFile: boolean;
}> {
  if (source.catalog !== undefined) {
    return { hash: source.catalog.hash, artifact: source.catalog, fromFile: false };
  }
  const listed = await readHashFile(source.catalogDir);
  if (listed !== undefined) return { hash: listed, fromFile: true };
  const { sealGenerated } = await (generatedPrintModule ??=
    import("../dialects/pg/generated-print.js"));
  const { catalogHash } = await (documentModule ??= import("../contracts/catalog/document.js"));
  const catalog = await schemaCatalog(schema);
  sealGenerated(catalog);
  return { hash: catalogHash(await placed(schema, catalog, namespace)), fromFile: false };
}

/**
 * The catalog `okm build` would hash, when a table sets `namespace`.
 *
 * `schema()` compiles every table into `public`, and the build places them. Without that a
 * schema with the option never matches `okm_meta` (OKM1520). A schema with no table option is
 * returned as it is, so its hash does not change and placement is not loaded.
 */
async function placed(schema: QuerySchema, source: Catalog, namespace: string): Promise<Catalog> {
  if (!Object.values(schema.model).some((table) => table.namespace !== undefined)) return source;
  const { declaredPlacement, placeCatalog } = await (placeCatalogModule ??=
    import("../dialects/pg/place-catalog.js"));
  const declared = declaredPlacement(schema);
  return placeCatalog(source, namespace, new Map(), declared.functions, declared.tables);
}

async function schemaCatalog(schema: QuerySchema): Promise<Catalog> {
  const input = compileInputOf(schema);
  if (input !== undefined) {
    // D365. A bundler inlines this import. An artifact returns before schemaCatalog.
    const { compileCatalog } = await (catalogCompileModule ??=
      import("../dialects/pg/catalog-compile.js"));
    return compileCatalog(input);
  }
  const value: unknown = Reflect.get(schema, "catalog");
  if (typeof value !== "object" || value === null || !("objects" in value)) {
    throw new OkmError("OKM1520", "The schema has no catalog to compare.", {
      fix: {
        summary: "Pass the schema() result to connect, or a catalog artifact from okm build.",
      },
    });
  }
  return value as Catalog;
}

async function readHashFile(catalogDir: string | undefined): Promise<string | undefined> {
  const text = await readText(`${artifactDir(catalogDir)}/catalog.hash`);
  if (text === undefined) return undefined;
  const hash = catalogFileText(text, "catalog.hash").trim();
  return hash.length === 0 ? undefined : hash;
}
