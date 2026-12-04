/**
 * Shared reset and lost-connection guard for a reserved connection.
 *
 * node-postgres, Bun.sql, and PGlite load this with the first reserve.
 * postgres.js keeps its own copy: a second module in that adapter bundle
 * crosses the incremental size gate.
 */

import { isConnectionLost } from "../../contracts/connection.js";
import { rejectClosed } from "../failure.js";

const RESET_ALL = "RESET ALL";
const UNLOCK = "SELECT pg_advisory_unlock_all()";

/**
 * The statement that puts a client's startup `search_path` back after `RESET ALL`.
 *
 * `RESET ALL` returns the session to the server's own default. Behind a transaction pooler that
 * default is the pooler's, so a client that started with a path would lose it. `set_config` takes
 * the same text a startup parameter does, so a list such as `"app", public` is read the same way.
 *
 * @param searchPath - The path the client started with
 * @returns One statement
 */
export function restorePath(searchPath: string): string {
  return `SELECT set_config('search_path', '${searchPath.replaceAll("'", "''")}', false)`;
}

/** Set when the reserved socket is gone. */
export type Lost = {
  on: boolean;
};

/**
 * Clears session state on a reserved connection.
 *
 * `RESET ALL`, the restore of the client's `search_path`, and `pg_advisory_unlock_all()` go in one
 * message, so a release is one round trip. A pooler that tracks the path sees only the final
 * value. A failed reset rolls back and tries once more. The caller supplies `run`. PGlite takes
 * one statement per query, so it passes `joined: false` and gets them one at a time.
 *
 * @param depth - Open transaction depth. Above zero, roll back first
 * @param run - Executes one statement on the reserved connection
 * @param searchPath - The path the client started with, when it has one
 * @param joined - Send the statements as one message. Default `true`
 */
export async function resetSession(
  depth: number,
  run: (text: string) => Promise<unknown>,
  searchPath?: string,
  joined = true,
): Promise<void> {
  const parts = searchPath === undefined ? [RESET_ALL] : [RESET_ALL, restorePath(searchPath)];
  parts.push(UNLOCK);
  const texts = joined ? [parts.join("; ")] : parts;
  const clear = async (): Promise<void> => {
    for (const text of texts) await run(text);
  };
  if (depth > 0) await run("ROLLBACK").catch(() => undefined);
  try {
    await clear();
  } catch {
    await run("ROLLBACK").catch(() => undefined);
    await clear();
  }
}

/**
 * Clears a PGlite session the same way {@link resetSession} clears the others.
 *
 * Rollback goes through the session so its depth is cleared on failure too.
 *
 * PGlite takes one statement per query, so the path goes back in a second one. There is no pooler
 * between the two.
 *
 * @param session - The single PGlite connection
 * @param searchPath - The path the session started with, when it has one
 */
export async function resetQueried(
  session: {
    inTransaction(): boolean;
    rollback(): Promise<void>;
    query(text: string, params: undefined, watch: undefined): Promise<unknown>;
  },
  searchPath?: string,
): Promise<void> {
  await resetSession(
    session.inTransaction() ? 1 : 0,
    (text) =>
      text === "ROLLBACK" ? session.rollback() : session.query(text, undefined, undefined),
    undefined,
    false,
  );
  if (searchPath !== undefined) await session.query(restorePath(searchPath), undefined, undefined);
}

/**
 * Refuses the next statement after the reserved connection is gone.
 *
 * The first lost-connection error sets the flag.
 *
 * @param lost - Set when the socket is gone
 * @param run - The statement
 * @returns The statement, or a closed-pool rejection
 */
export function refuseWhenLost<T>(lost: Lost, run: () => Promise<T>): Promise<T> {
  if (lost.on) return rejectClosed();
  return run().catch((error: unknown) => {
    if (isConnectionLost(error)) lost.on = true;
    throw error;
  });
}
