/**
 * What a failed step says about itself.
 *
 * The apply error keeps its code. `okm_steps.error_code` and the advice read
 * the SQLSTATE the server sent, so a duplicate key is `unique`, not `invalid`.
 */

import type { OkmError } from "../../contracts/error.js";
import { mapPostgresError } from "../../dialects/pg/errors.js";

/** Unique, check, not-null, and foreign-key violations: the rows are the problem. */
const DATA_STATES: ReadonlySet<string> = new Set(["23505", "23514", "23502", "23503"]);

/** The command whose step failed. */
export type StepCommand = "apply" | "push";

/** What to run again, in the words of a fix. */
export function runAgain(command: StepCommand): string {
  return command === "push" ? "run okm push again" : "run apply again";
}

/**
 * What a rerun does, said once for every apply failure.
 *
 * A committed step is in `okm_history` and is not run again. A step that
 * shared a transaction with the one that failed was rolled back with it.
 */
export const REPEAT_NOTE =
  "Steps committed earlier are not repeated. A step that rolled back with its transaction runs again.";

/**
 * The server's `DETAIL` line, from the error or its causes.
 *
 * Postgres puts what broke the statement there: `Key (id)=(1) is duplicated.`
 * The driver message carries only the first line.
 *
 * @param error - Driver error, or whatever a step threw
 * @returns The detail, or an empty string
 */
function serverDetail(error: unknown): string {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const detail: unknown = Reflect.get(current, "detail");
    if (typeof detail === "string" && detail.trim().length > 0) return detail.trim();
    current = Reflect.get(current, "cause");
  }
  return "";
}

/**
 * Adds the server's `DETAIL` after the failure sentence.
 *
 * @param message - The driver message
 * @param error - Driver error, or whatever a step threw
 * @returns The message, closed with a period, then the detail when there is one
 */
export function withServerDetail(message: string, error: unknown): string {
  const detail = serverDetail(error);
  if (detail === "" || message.includes(detail)) return message;
  const closed = /[.!?]$/.test(message.trimEnd()) ? message.trimEnd() : `${message.trimEnd()}.`;
  return `${closed} ${detail}`;
}

/**
 * The SQLSTATE of a failure, from the error or its causes.
 *
 * @param error - Driver error, or whatever a step threw
 * @returns Five characters, or `undefined`
 */
export function sqlstateOf(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    for (const key of ["sqlstate", "code"]) {
      const value: unknown = Reflect.get(current, key);
      if (typeof value === "string" && /^[0-9A-Z]{5}$/.test(value)) return value;
    }
    current = Reflect.get(current, "cause");
  }
  return undefined;
}

/**
 * Whether the step failed on rows that already exist.
 *
 * @param error - Driver error, or whatever a step threw
 * @returns `true` for 23505, 23514, 23502, and 23503
 */
export function isDataFailure(error: unknown): boolean {
  const state = sqlstateOf(error);
  return state !== undefined && DATA_STATES.has(state);
}

/**
 * Whether the server cancelled the statement at `statement_timeout`.
 *
 * @param error - Driver error, or whatever a step threw
 * @returns `true` for 57014 that names the statement timeout
 */
export function isStatementTimeout(error: unknown): boolean {
  if (sqlstateOf(error) !== "57014") return false;
  const message = error instanceof Error ? error.message : "";
  return /statement timeout/i.test(message);
}

/**
 * The value `okm_steps.error_code` stores.
 *
 * An `OKM` code stays. Any other failure stores the kind of the server error:
 * `unique`, `check`, `not_null`, `foreign_key`, `timeout`, and so on.
 *
 * @param error - What the step threw
 * @param wrapped - The error apply reports
 * @returns The code to store
 */
export function storedFailureCode(error: unknown, wrapped: OkmError): string {
  if (/^OKM\d+$/.test(wrapped.code) || sqlstateOf(error) === undefined) return wrapped.code;
  return mapPostgresError(error).kind;
}
