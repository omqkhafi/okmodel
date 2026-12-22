/**
 * Ends a unit on a reserved connection: the commit, and the whole read unit in one round trip.
 *
 * A reserved connection that can do it carries a function under `Symbol.for("okmodel.commit.reset")`
 * (`joinCommit` in `src/adapters/pg/reserved.ts` sets it). `tx()` and every scoped unit that holds a
 * connection (`rlsTenancy`, `sessionSettings`, replica reads) call this one function, so the rule
 * lives here once.
 */

import type {
  DriverConnection,
  ExecuteOptions,
  ExecuteResult,
  Statement,
} from "../contracts/driver.js";

const COMMIT_RESET = Symbol.for("okmodel.commit.reset");
const UNIT = Symbol.for("okmodel.unit");

/**
 * Sends statements under one `Sync` and waits once (`joinUnit` in `src/adapters/pg/reserved.ts`).
 *
 * The server runs them in order and skips everything after the first failure, `BEGIN` included, so
 * no statement can run outside the transaction the first one opens. `commit` appends `COMMIT` and
 * the release statements, each as its own statement. `failed` receives the index of the statement
 * that failed, and the call rejects with its error.
 */
export type UnitRun = (
  statements: readonly Statement[],
  options: ExecuteOptions | undefined,
  commit: boolean,
  failed?: (index: number) => void,
) => Promise<readonly ExecuteResult[]>;

/**
 * The one-round-trip runner of a reserved connection.
 *
 * postgres.js, node-postgres, and Neon over WebSocket offer it. Bun.sql and PGlite do not.
 *
 * @param conn - The reserved connection
 * @returns The runner, or `undefined` when statements have to be awaited one by one
 */
export function unitRunner(conn: DriverConnection): UnitRun | undefined {
  const run: unknown = Reflect.get(conn, UNIT);
  return typeof run === "function" ? (run as UnitRun) : undefined;
}

/**
 * Runs one `READ ONLY` unit: `BEGIN`, the preludes, the statements, and the commit
 * (`decision:a-scoped-read-is-one-round-trip`).
 *
 * With {@link unitRunner} all of it is one round trip. Without it each statement is awaited, and
 * `options` reach the statements, not the preludes. A failure rolls back and rethrows.
 *
 * @param conn - The reserved connection. The caller releases it
 * @param preludes - The `set_config` statements
 * @param statements - The statements the caller asked for
 * @param options - Deadline and cancellation
 * @returns One result per statement, preludes left out
 */
export async function readUnit(
  conn: DriverConnection,
  preludes: readonly Statement[],
  statements: readonly Statement[],
  options: ExecuteOptions | undefined,
): Promise<readonly ExecuteResult[]> {
  const run = unitRunner(conn);
  try {
    if (run !== undefined) {
      const all = [{ text: "begin read only" }, ...preludes, ...statements];
      return (await run(all, options, true)).slice(1 + preludes.length);
    }
    await conn.execute("begin read only");
    for (const prelude of preludes) await conn.execute(prelude.text, prelude.params);
    const results: ExecuteResult[] = [];
    for (const statement of statements) {
      results.push(await conn.execute(statement.text, statement.params, options));
    }
    await commitAndClear(conn);
    return results;
  } catch (error) {
    await conn.execute("rollback").catch(() => undefined);
    throw error;
  }
}

/**
 * Sends `COMMIT`, joined with the release statements when the connection offers it.
 *
 * `ROLLBACK` is never joined, and a `COMMIT` that fails stops the message, so the release that
 * follows still clears the session. A connection without the symbol, such as a test wrapper or
 * PGlite, gets `COMMIT` alone and a clearing release, as before. After a joined commit the adapter
 * marks the session clear, so the release does not clear it again.
 *
 * @param conn - The reserved connection with a transaction open
 */
export async function commitAndClear(conn: DriverConnection): Promise<void> {
  const joined: unknown = Reflect.get(conn, COMMIT_RESET);
  if (typeof joined === "function") await (joined as () => Promise<unknown>).call(conn);
  else await conn.execute("COMMIT");
}
