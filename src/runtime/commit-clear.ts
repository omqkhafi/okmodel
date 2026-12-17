/**
 * Commits a reserved connection and clears its session in one message, when the driver can.
 *
 * A reserved connection that can do it carries a function under `Symbol.for("okmodel.commit.reset")`
 * (`joinCommit` in `src/adapters/pg/reserved.ts` sets it). `tx()` and every scoped unit that holds a
 * connection (`rlsTenancy`, `sessionSettings`, replica reads) call this one function, so the rule
 * lives here once.
 */

import type { DriverConnection } from "../contracts/driver.js";

const COMMIT_RESET = Symbol.for("okmodel.commit.reset");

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
