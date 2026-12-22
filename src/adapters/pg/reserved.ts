/**
 * Shared reset and lost-connection guard for a reserved connection.
 *
 * node-postgres, Bun.sql, and PGlite load this with the first reserve.
 * postgres.js keeps its own copy: a second module in that adapter bundle
 * crosses the incremental size gate.
 */

import { isConnectionLost } from "../../contracts/connection.js";
import type { ExecuteOptions, ExecuteResult, Statement } from "../../contracts/driver.js";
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

/**
 * The statements that clear a reserved connection, in the order they run.
 *
 * @param searchPath - The path the client started with, when it has one
 * @returns `RESET ALL`, the path restore when there is a path, and the advisory unlock
 */
function releaseParts(searchPath: string | undefined): string[] {
  return searchPath === undefined
    ? [RESET_ALL, UNLOCK]
    : [RESET_ALL, restorePath(searchPath), UNLOCK];
}

/**
 * The key the runtime reads to commit and clear in one message.
 *
 * A reserved connection that can do it carries a function under this symbol, not enumerable and
 * not in `DriverConnection`. The runtime calls it in place of `execute("COMMIT")`. A connection
 * without it, such as a test wrapper, gets `COMMIT` and a release that clears, as before.
 */
export const COMMIT_RESET = Symbol.for("okmodel.commit.reset");

/**
 * `COMMIT` and the release statements as one parameterless simple-query message.
 *
 * `ROLLBACK` is never joined, and a failed `COMMIT` stops the message, so the release that follows
 * still has to run.
 *
 * @param searchPath - The path the client started with, when it has one
 * @returns The message text
 */
export function commitResetText(searchPath: string | undefined): string {
  return ["COMMIT", ...releaseParts(searchPath)].join("; ");
}

/**
 * Gives a reserved connection the joined commit.
 *
 * The property is configurable, so a wrapper that is a `Proxy` can return its own value for it.
 *
 * @param connection - The connection `reserve()` returned
 * @param text - `COMMIT` and the release statements, as {@link commitResetText} builds them
 * @param cleared - Runs once the message succeeded, so the release knows the session is clear
 * @returns The same connection
 */
export function joinCommit<T extends { execute(text: string): Promise<unknown> }>(
  connection: T,
  text: string,
  cleared: () => void,
): T {
  Object.defineProperty(connection, COMMIT_RESET, {
    configurable: true,
    value: async (): Promise<unknown> => {
      const done = await connection.execute(text);
      cleared();
      return done;
    },
  });
  return connection;
}

/**
 * The key of the one-round-trip unit (`UnitRun` in `src/runtime/commit-clear.ts`).
 *
 * Not enumerable and not in `DriverConnection`, so a wrapper that copies a connection's members
 * gets the statements one by one, as before.
 */
export const UNIT = Symbol.for("okmodel.unit");

/**
 * Gives a reserved connection a unit that runs its statements under one `Sync`.
 *
 * With `commit`, `COMMIT` and each release statement follow as statements of their own, never one
 * multi-statement message. A failure skips the rest, `COMMIT` included: the caller rolls back and
 * the release clears.
 *
 * @param connection - The connection `reserve()` returned
 * @param searchPath - The path the client started with, when it has one
 * @param send - Runs statements under one `Sync`, with the adapter's own guard, deadline, and error
 *   mapping. `last` is the index of the caller's last statement, which carries the unit's notices
 * @param cleared - Runs once the commit and the clear succeeded
 * @returns The same connection
 */
export function joinUnit<T extends object>(
  connection: T,
  searchPath: string | undefined,
  send: (
    statements: readonly Statement[],
    options: ExecuteOptions | undefined,
    failed: ((index: number) => void) | undefined,
    last: number,
  ) => Promise<readonly ExecuteResult[]>,
  cleared: () => void,
): T {
  Object.defineProperty(connection, UNIT, {
    configurable: true,
    value: async (
      statements: readonly Statement[],
      options: ExecuteOptions | undefined,
      commit: boolean,
      failed?: (index: number) => void,
    ): Promise<readonly ExecuteResult[]> => {
      const last = statements.length - 1;
      if (!commit) return send(statements, options, failed, last);
      const tail = ["COMMIT", ...releaseParts(searchPath)].map((text) => ({ text }));
      const results = await send([...statements, ...tail], options, failed, last);
      cleared();
      return results.slice(0, statements.length);
    },
  });
  return connection;
}

/**
 * Lets the runtime close the connection of a transaction stopped with a statement running.
 *
 * The runtime calls `close` in place of `ROLLBACK`, and the release that follows ends the
 * connection. A connection without it, such as a test wrapper, gets `ROLLBACK` as before.
 *
 * @param connection - The connection `reserve()` returned
 * @param close - Marks the connection to be closed on release
 * @returns The same connection
 */
export function markDiscard<T extends object>(connection: T, close: () => void): T {
  Object.defineProperty(connection, Symbol.for("okmodel.connection.discard"), {
    configurable: true,
    value: close,
  });
  return connection;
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
  const parts = releaseParts(searchPath);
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
