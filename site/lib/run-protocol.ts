/**
 * Messages between the Run button and the example worker.
 *
 * The button sends a start or an abort. The worker sends the plan, a
 * sentence, or notice that the database closed. Nothing in this file reads
 * the example source.
 */

/** Visible name of the button. The text is the accessible name. */
export const RUN_BUTTON_LABEL = "Run with PGlite";

/** How long one run may take before the worker aborts it. */
export const RUN_TIMEOUT_MS = 10_000;

/** Shown when the worker cannot start, or the database files fail to load. */
export const RUN_UNSUPPORTED_MESSAGE = "This example cannot run in this browser.";

/** Shown on the first press while the database files download. */
export const RUN_DOWNLOAD_MESSAGE = "Downloading the database. This happens once.";

/** How long the download may go without a byte before the page gives up. */
export const RUN_STALL_MS = 20_000;

/** Shown when the download stops moving for {@link RUN_STALL_MS}. */
export const RUN_STALL_MESSAGE =
  "The database download stopped. Check the connection and press Run again.";

/** Shown once the database is ready, while the plan is applied and planned again. */
export const RUN_PROGRESS_MESSAGE = "Migrating: applying the plan, then planning again.";

/** Shown when a run exceeds {@link RUN_TIMEOUT_MS} after the database is ready. */
export const RUN_TIMEOUT_MESSAGE = "This example took longer than 10 seconds.";

/** One planned statement. */
export type RunStep = {
  readonly class: string;
  readonly sql: string;
};

/** What the worker posts. `generation` drops a result after the next press. */
export type RunEvent =
  | { readonly type: "ready"; readonly generation: number }
  | {
      readonly type: "result";
      readonly generation: number;
      readonly first: readonly RunStep[];
      readonly second: readonly RunStep[];
    }
  | { readonly type: "error"; readonly generation: number; readonly message: string }
  | { readonly type: "closed"; readonly generation: number }
  | {
      readonly type: "progress";
      readonly generation: number;
      /** Bytes of the database files received so far. */
      readonly loaded: number;
      /** Bytes of all the database files. */
      readonly total: number;
    };

/** What the button posts. */
export type RunInbound =
  | { readonly type: "start"; readonly id: string; readonly generation: number }
  | { readonly type: "abort" };

/**
 * Narrows a worker message.
 *
 * @param value - `postMessage` data
 */
export function isRunEvent(value: unknown): value is RunEvent {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  const type = value.type;
  if (
    type !== "ready" &&
    type !== "result" &&
    type !== "error" &&
    type !== "closed" &&
    type !== "progress"
  ) {
    return false;
  }
  if (!("generation" in value) || typeof value.generation !== "number") return false;
  return true;
}

/**
 * Narrows a button message.
 *
 * @param value - `postMessage` data
 */
export function isRunInbound(value: unknown): value is RunInbound {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  if (value.type === "abort") return true;
  if (value.type !== "start") return false;
  if (!("id" in value) || typeof value.id !== "string") return false;
  return "generation" in value && typeof value.generation === "number";
}
