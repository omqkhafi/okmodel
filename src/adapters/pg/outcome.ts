/**
 * The question a probe connection asks about a transaction whose COMMIT was never answered.
 *
 * `pg_xact_status` is PostgreSQL 13 and later, and the server keeps the answer for a transaction
 * until its id is older than the oldest the cluster still remembers. Every adapter that opens a
 * probe connection (postgres.js, node-postgres, Bun.sql) sends this one statement and reads the
 * first cell. Loaded with the first probe.
 */

import type { TransactionOutcome } from "../../contracts/driver.js";

/** The statement. `$1` is the id the runtime read before COMMIT, as text. */
export const OUTCOME_SQL = "select pg_xact_status($1::xid8)::text";

/**
 * Maps the server's word to what the runtime acts on.
 *
 * `in progress`, NULL (the id is too old to be remembered), and anything else are `unknown`: only
 * `committed` and the server's `aborted` settle a transaction. The runtime word for `aborted` is
 * `rolled_back`.
 *
 * @param status - First cell of the answer
 * @returns The outcome
 */
export function outcomeOf(status: unknown): TransactionOutcome {
  if (status === "committed") return "committed";
  if (status === "aborted") return "rolled_back";
  return "unknown";
}
