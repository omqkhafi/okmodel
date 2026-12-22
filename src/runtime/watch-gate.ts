/**
 * The WAL gate of a floor run (decision:floor-runs-only-when-the-wal-moved).
 *
 * A floor run is skipped when the database is where it was before the last completed run read
 * it. "Where" is the WAL position and the transaction snapshot: the position stays identical on
 * an idle server and moves on every logged commit, and the snapshot changes when a commit whose
 * record is already in the WAL becomes visible.
 */

import type { DriverPool } from "../contracts/driver.js";

/** On a standby the insert position is refused, and the replay position is what a read sees. */
const POSITION =
  "select (case when pg_is_in_recovery() then pg_last_wal_replay_lsn() else pg_current_wal_insert_lsn() end)::text, pg_current_snapshot()::text";

/** A pool that may answer a read from another server than the last one. A topology sets it. */
const ROUTED = Symbol.for("okmodel.pool.routed");

/** A read that has not answered by now decides nothing, and the run does not wait for it. */
const DEADLINE_MS = 2_000;

const reads = new WeakMap<DriverPool, Promise<string | undefined>>();
const off = new WeakSet<DriverPool>();

/**
 * Where the database is now. Calls that arrive while a read is in flight on the pool share it,
 * and nothing is kept once it settles.
 *
 * @param pool - The subscription's pool, under every scope wrapper
 * @returns `undefined` when the gate cannot decide: a routed pool, a standby that has replayed
 *   nothing, a read with no answer in two seconds, or a pool where the query failed once, which
 *   stays off
 */
export function walPosition(pool: DriverPool): Promise<string | undefined> {
  if (ROUTED in pool || off.has(pool)) return Promise.resolve(undefined);
  const pending = reads.get(pool);
  if (pending !== undefined) return within(pending);
  const read = Promise.resolve()
    .then(() => pool.execute(POSITION, [], { replay: true }))
    .then(
      (result) => {
        const [lsn, snapshot] = result.rows[0] ?? [];
        return typeof lsn === "string" ? `${lsn} ${String(snapshot)}` : undefined;
      },
      () => {
        off.add(pool);
        return undefined;
      },
    )
    .finally(() => {
      reads.delete(pool);
    });
  reads.set(pool, read);
  return within(read);
}

function within(read: Promise<string | undefined>): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), DEADLINE_MS);
    void read.then((position) => {
      clearTimeout(timer);
      resolve(position);
    });
  });
}
