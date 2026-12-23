/**
 * PGlite startup, loaded from {@link import("./pglite.ts").open}.
 *
 * Contrib bundles have to be passed before wasm init. `open` loads this
 * module with a dynamic import so the connect entry does not carry it.
 */

import { PGlite, type QueryOptions } from "@electric-sql/pglite";

// One `import()` per module: Bun can run the callbacks of two out of order.
let pglitePgvectorModule: Promise<typeof import("./pglite-pgvector.js")> | undefined;
let pgliteWireModule: Promise<typeof import("./pglite-wire.js")> | undefined;

type NoticeEvent = {
  severity?: string | undefined;
  code?: string | undefined;
  message?: string | undefined;
};

/**
 * Loads declared extension bundles. A name PGlite does not ship is skipped.
 *
 * `vector` is not a contrib bundle: it comes from `@electric-sql/pglite-pgvector`, imported
 * only when it is declared, and OKM1946 when that package is missing. For any other name
 * `CREATE EXTENSION` still runs later, and a missing bundle fails there.
 *
 * @param names - Extension names from the catalog
 * @returns Bundles keyed by name, or `undefined` when none loaded
 * @throws OkmError OKM1946 when `vector` is declared and the pgvector package is missing
 */
export async function loadContrib(
  names: readonly string[],
): Promise<Record<string, unknown> | undefined> {
  const loaded: Record<string, unknown> = {};
  for (const name of names) {
    if (name === "vector") {
      loaded.vector = await (
        await (pglitePgvectorModule ??= import("./pglite-pgvector.js"))
      ).loadPgvector();
      continue;
    }
    try {
      // import-once: allow PGlite extension, a variable path
      const mod = (await import(`@electric-sql/pglite/contrib/${name}`)) as Record<string, unknown>;
      const ext = mod[name];
      if (ext !== undefined) loaded[name] = ext;
    } catch {
      // plpgsql and other builtins are not contrib bundles.
    }
  }
  return Object.keys(loaded).length === 0 ? undefined : loaded;
}

/**
 * Starts one PGlite database.
 *
 * @param dataDir - Data directory, including `memory://`
 * @param onNotice - Receives server notices for the statement in flight
 * @param extensions - Contrib bundles, omitted when the schema declares none
 * @param searchPath - Session `search_path`, set once: PGlite has one session
 * @param loadDataDir - Dump of a prepared data directory. The database starts from it, without `initdb`
 * @returns The database, reused query options, and the wire failure mapper
 */
export async function openPglite(
  dataDir: string,
  onNotice: (notice: NoticeEvent) => void,
  extensions: Record<string, unknown> | undefined,
  searchPath?: string,
  loadDataDir?: Blob,
  driver?: Readonly<Record<string, unknown>>,
): Promise<{
  readonly db: PGlite;
  readonly options: QueryOptions;
  readonly fail: (error: unknown) => Promise<unknown>;
}> {
  const wire = await (pgliteWireModule ??= import("./pglite-wire.js"));
  const db = new PGlite({
    ...(driver as object | undefined),
    dataDir,
    parsers: wire.parsers,
    serializers: wire.serializers,
    ...(loadDataDir === undefined ? {} : { loadDataDir }),
    ...(extensions === undefined ? {} : { extensions: extensions as never }),
  });
  await db.waitReady;
  if (searchPath !== undefined) await db.exec(`set search_path to ${searchPath}`);
  return {
    db,
    options: {
      rowMode: "array",
      parsers: wire.parsers,
      serializers: wire.serializers,
      onNotice,
    },
    fail: (error) => wire.fail(error),
  };
}
