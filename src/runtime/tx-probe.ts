/**
 * Asks the server how a transaction ended when its COMMIT was sent and the answer never came.
 *
 * Loaded the first time that happens under `LostCommit.resolve`. The pool opens the connection
 * (`DriverPool.outcome`); this module decides how often to ask and when to stop.
 */

import type { DriverPool } from "../contracts/driver.js";

/** Most questions asked about one transaction. */
export const PROBE_ATTEMPTS = 3;
/** Wait between two questions, in milliseconds. */
export const PROBE_GAP_MS = 200;
/** Longest the whole check may take, in milliseconds. */
export const PROBE_TOTAL_MS = 2_000;
/** Longest one probe connection may take to connect and answer, in milliseconds. */
export const PROBE_CONNECT_MS = 1_000;

/** `failed` is every question failing: the server was never reached. */
export type Settled = "committed" | "rolled_back" | "unknown" | "failed";

/**
 * Asks until the server says `committed` or `rolled_back`, or the bounds run out.
 *
 * `unknown` is a server that answered without settling it (still running, or no longer
 * remembered). `failed` is no answer at all. `stopped` ends the check early with `unknown`: a
 * caller who gave up never sees a late answer, because there is nothing left to deliver it to.
 *
 * @param pool - The pool of the primary the transaction ran on
 * @param id - The transaction id read before COMMIT
 * @param stopped - True once the caller no longer waits
 * @returns How it ended
 */
export async function settle(
  pool: DriverPool,
  id: string,
  stopped: () => boolean,
): Promise<Settled> {
  if (pool.outcome === undefined) return "failed";
  const end = Date.now() + PROBE_TOTAL_MS;
  let answered = false;
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      if (Date.now() + PROBE_GAP_MS >= end) break;
      await new Promise<void>((resolve) => setTimeout(resolve, PROBE_GAP_MS));
    }
    if (stopped()) return "unknown";
    try {
      const seen = await pool.outcome(id, Math.min(PROBE_CONNECT_MS, end - Date.now()));
      if (stopped()) return "unknown";
      if (seen !== "unknown") return seen;
      answered = true;
    } catch {
      // The server could not be asked. The next attempt may reach it.
    }
  }
  return answered ? "unknown" : "failed";
}
