/**
 * Runs one marked schema in a worker.
 *
 * The catalog compilers are installed before any example is imported.
 * `planMigration` is the planner. The scratch checker is replaced at bundle
 * time because this file's graph would otherwise pull in `postgres`.
 */

import type { Catalog } from "../../src/contracts/catalog/types.js";
import { armCatalog } from "../../src/dialects/pg/catalog-arm.js";
import type { CatalogQuery } from "../../src/dialects/pg/introspect.js";
import { introspectSchema } from "../../src/dialects/pg/introspect.js";
import { planMigration } from "../../src/tooling/migrate/plan.js";
import { runJob, schemaCatalog, type RunDatabase } from "./execute.js";
import { watchDownloads } from "./download.js";
import { openMemoryDatabase } from "./pglite-db.js";
import { isRunInbound, type RunEvent, type RunStep } from "../../site/lib/run-protocol.js";
import { createRunQueue } from "./queue.js";
import { loadExample } from "./registry.js";

armCatalog();

const scope = globalThis as {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage?: (message: RunEvent) => void;
};

let pressed = 0;
let rejectOpen: ((error: Error) => void) | undefined;

const downloads = watchDownloads(
  (loaded, total) => post({ type: "progress", generation: pressed, loaded, total }),
  (error) => rejectOpen?.(error),
);

const queue = createRunQueue((signal, generation, id, arm) => {
  pressed = generation;
  return runJob({
    signal,
    generation,
    load: () => loadCatalog(id),
    open: openDatabase,
    plan: planSteps,
    introspect: readLive,
    arm,
    emit: post,
  });
});

scope.onmessage = (event) => {
  if (!isRunInbound(event.data)) return;
  if (event.data.type === "abort") {
    queue.abort();
    return;
  }
  queue.start(event.data.id, event.data.generation);
};

/**
 * Posts one event to the page. A missing port means the worker is already gone.
 *
 * @param event - Result, error, or close
 */
function post(event: RunEvent): void {
  scope.postMessage?.(event);
}

/**
 * Opens the database. A failed file download rejects at once with the file
 * name, because PGlite itself may wait on that file forever.
 */
function openDatabase(): Promise<RunDatabase> {
  return new Promise<RunDatabase>((resolve, reject) => {
    rejectOpen = reject;
    openMemoryDatabase().then(resolve, (error: unknown) => {
      console.error(error);
      reject(downloads.failure() ?? error);
    });
  });
}

/**
 * Loads a compiled example and reads its catalog.
 *
 * @param id - Fence id
 */
async function loadCatalog(id: string): Promise<{ readonly catalog: Catalog }> {
  return { catalog: schemaCatalog(await loadExample(id)) };
}

/**
 * The SQL plan from `before` to `after`.
 *
 * @param before - Empty catalog, or the live database
 * @param after - The example
 */
function planSteps(before: Catalog, after: Catalog): readonly RunStep[] {
  const plan = planMigration({ before, after, name: "run" });
  return plan.steps.map((step) => ({ class: step.class, sql: step.sql }));
}

/**
 * Reads the `public` schema back.
 *
 * @param db - The database the plan was applied to
 */
function readLive(db: RunDatabase): Promise<Catalog> {
  return introspectSchema(queryOf(db), "public");
}

/**
 * Adapts the runner database to the introspection connection.
 *
 * @param db - Open database
 */
function queryOf(db: RunDatabase): CatalogQuery {
  return {
    query: (text, params) => db.query(text, params),
    isolate: (body) => db.isolate((query) => body(queryOfQuery(query))),
  };
}

/**
 * Presents a runner query as the introspection connection.
 *
 * @param query - Query functions from {@link RunDatabase.isolate}
 */
function queryOfQuery(query: {
  query: CatalogQuery["query"];
  isolate?: CatalogQuery["isolate"];
}): CatalogQuery {
  return query.isolate === undefined
    ? { query: query.query }
    : { query: query.query, isolate: query.isolate };
}
