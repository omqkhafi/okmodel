/**
 * Plans a schema, applies it, and plans again.
 *
 * The database and the planner are passed in. A browser worker passes
 * PGlite and `planMigration`. A test passes fakes. Leaving aborts the
 * signal; the database is closed when one was opened.
 */

import { catalog } from "../../src/contracts/catalog/build.js";
import type { Catalog } from "../../src/contracts/catalog/types.js";
import {
  RUN_TIMEOUT_MESSAGE,
  RUN_UNSUPPORTED_MESSAGE,
  type RunEvent,
  type RunStep,
} from "../../site/lib/run-protocol.js";

/** A database the runner can execute, query, and close. */
export type RunDatabase = {
  /**
   * Runs one statement.
   *
   * @param sql - SQL from the plan
   */
  exec(sql: string): Promise<void>;
  /**
   * Runs a query and returns object rows.
   *
   * @param text - SQL
   * @param params - Bound parameters
   */
  query(text: string, params?: readonly string[]): Promise<readonly Record<string, unknown>[]>;
  /**
   * Runs `body` and rolls it back.
   *
   * @param body - Statements that must not be kept
   */
  isolate<T>(body: (query: RunQuery) => Promise<T>): Promise<T>;
  /** Closes the database. A second call is safe. */
  close(): Promise<void>;
};

/** The query shape introspection passes to {@link RunDatabase.isolate}. */
export type RunQuery = {
  query(text: string, params?: readonly string[]): Promise<readonly Record<string, unknown>[]>;
  isolate?<T>(body: (query: RunQuery) => Promise<T>): Promise<T>;
};

/** What one press needs. */
export type RunJobInput = {
  readonly generation: number;
  readonly signal: AbortSignal;
  /** Loads the compiled example. */
  load(): Promise<{ readonly catalog: Catalog }>;
  /** Opens a fresh database. */
  open(): Promise<RunDatabase>;
  /**
   * Plans from `before` to `after`.
   *
   * @param before - Empty, or the database just read
   * @param after - The example catalog
   */
  plan(before: Catalog, after: Catalog): readonly RunStep[];
  /**
   * Reads the database back into a catalog.
   *
   * @param db - The database the plan was applied to
   */
  introspect(db: RunDatabase): Promise<Catalog>;
  /**
   * Starts the timeout. Called once the database is ready, after its files
   * have loaded.
   */
  arm(): void;
  /**
   * Receives the outcome. Called at most once for a result or an error, then
   * once for `closed` when a database was opened.
   *
   * @param event - Result, error, or close
   */
  emit(event: RunEvent): void;
};

/**
 * The catalog object an example module exported, if it has one.
 *
 * @param mod - Module namespace
 * @returns The catalog
 */
export function schemaCatalog(mod: Record<string, unknown>): Catalog {
  const values =
    mod.default === undefined ? Object.values(mod) : [mod.default, ...Object.values(mod)];
  for (const value of values) {
    if (typeof value !== "object" || value === null || !("catalog" in value)) continue;
    const document = value.catalog;
    if (isCatalog(document)) return document;
  }
  throw new Error("This example does not export a schema.");
}

/**
 * Runs one example to a second plan.
 *
 * A leave abort emits `closed` and no result. A timeout emits the timeout
 * sentence and `closed`. A throw emits the error sentence. The database is
 * closed whenever `open` produced one.
 *
 * @param input - The press, the example, and the database
 */
export async function runJob(input: RunJobInput): Promise<void> {
  const { signal, generation } = input;
  const emit = (event: RunEvent): void => {
    input.emit(event);
  };
  let db: RunDatabase | undefined;
  let opening: Promise<RunDatabase> | undefined;
  let phase: "load" | "open" | "run" = "load";
  try {
    if (signal.aborted) throw abortError(signal);
    const loaded = await settle(signal, input.load());
    if (signal.aborted) throw abortError(signal);
    const after = loaded.catalog;
    const first = input.plan(catalog([]), after);
    phase = "open";
    opening = input.open();
    db = await settle(signal, opening);
    phase = "run";
    input.arm();
    emit({ type: "ready", generation });
    for (const step of first) {
      await settle(signal, db.exec(step.sql));
    }
    const live = await settle(signal, input.introspect(db));
    if (signal.aborted) throw abortError(signal);
    const second = input.plan(live, after);
    if (signal.aborted) throw abortError(signal);
    emit({ type: "result", generation, first, second });
  } catch (error) {
    if (error instanceof RunLeave) return;
    const message =
      error instanceof RunTimeout
        ? error.message
        : error instanceof RunDownloadError
          ? error.message
          : phase === "open"
            ? RUN_UNSUPPORTED_MESSAGE
            : sentence(error);
    emit({ type: "error", generation, message });
  } finally {
    if (db !== undefined) {
      await db.close().catch(() => undefined);
      emit({ type: "closed", generation });
    } else if (opening !== undefined) {
      void opening.then(
        (opened) => {
          void opened.close().then(
            () => emit({ type: "closed", generation }),
            () => undefined,
          );
        },
        () => undefined,
      );
    }
  }
}

/**
 * Waits for `work` or for `signal` to abort, whichever is first.
 *
 * A rejection from `work` after abort is swallowed so it cannot surface as
 * an unhandled rejection.
 *
 * @param signal - Leave or timeout
 * @param work - The step in flight
 */
async function settle<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  void work.then(
    () => undefined,
    () => undefined,
  );
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * The error `signal` already carries.
 *
 * @param signal - An aborted signal
 */
function abortError(signal: AbortSignal): Error {
  if (signal.reason === "timeout") return new RunTimeout();
  return new RunLeave();
}

/**
 * A database file did not download. The message names the file and is shown
 * as written.
 */
export class RunDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunDownloadError";
  }
}

/** The reader left, or pressed Run again. */
class RunLeave extends Error {
  constructor() {
    super("stopped");
    this.name = "RunLeave";
  }
}

/** The run exceeded the limit. */
class RunTimeout extends Error {
  constructor() {
    super(RUN_TIMEOUT_MESSAGE);
    this.name = "RunTimeout";
  }
}

/**
 * First line of an error, capped so the panel stays one sentence.
 *
 * @param error - A thrown value
 */
function sentence(error: unknown): string {
  const message =
    error instanceof Error && error.message.length > 0 ? error.message : "The example failed.";
  const line = message.split("\n")[0] ?? "The example failed.";
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}

/**
 * Whether a value is a catalog document.
 *
 * @param value - A field read off an export
 */
function isCatalog(value: unknown): value is Catalog {
  return typeof value === "object" && value !== null && "objects" in value && "version" in value;
}
