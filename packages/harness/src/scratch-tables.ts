/**
 * The scratch tables a conformance case creates.
 *
 * `okm driver test` can run against a database that already holds okmodel
 * tables. A case drops only the names it asked for here, never a table that
 * merely starts with `okm_`.
 */

import type { DriverPool } from "../../../src/contracts/driver.js";

const created = new Set<string>();

/**
 * Names a scratch table and records it for {@link dropScratchTables}.
 *
 * @param prefix - Start of the name, for example `okm_e`
 * @returns A random table name
 */
export function scratchTableName(prefix = "okm_"): string {
  const name = `${prefix}${Math.random().toString(36).slice(2, 10)}`;
  created.add(name);
  return name;
}

/**
 * Drops the tables this process named since the last call.
 *
 * The pool may already be closed or the session aborted, so a failure here
 * leaves the table for the next run to find by name.
 *
 * @param pool - A pool on the target
 */
export async function dropScratchTables(pool: DriverPool): Promise<void> {
  const names = [...created];
  created.clear();
  for (const name of names) {
    try {
      await pool.execute(`DROP TABLE IF EXISTS ${name} CASCADE`);
    } catch {
      // See above.
    }
  }
}
