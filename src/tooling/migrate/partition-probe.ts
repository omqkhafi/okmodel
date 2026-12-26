/**
 * The row probe that runs before a conversion takes its lock.
 *
 * Apply loads this only when a step carries the marker. A featureless plan
 * does not.
 */

import type { DriverConnection } from "../../contracts/driver.js";
import { OkmError } from "../../contracts/error.js";

/**
 * The fix when a stored row is outside the partition a conversion attaches.
 *
 * The rows are good, so the fix does not ask to repair them.
 *
 * @param where - The bound check, or its negation
 * @returns A date or time range gets the two-migration path, any other bound a wider first partition
 */
export function conversionRowsFix(where: string): string {
  if (!/(?:>=|<) '\d{4}-\d{2}-\d{2}/.test(where)) {
    return "Widen the first partition so it holds those rows, then convert.";
  }
  return 'The rows are good: the first partition is too narrow for them. Put the old rows in one partition with partitions: { history: { from: MINVALUE, to: "<next month>" } }, apply, then switch to the width rule with origin at that month.';
}

const MARKER = /\/\* okm-partition-rows (\S+) \| ([\s\S]*?) \*\//;

const EXCLUSION = /add constraint ("(?:[^"]|"")+") exclude using /;

/** The first PostgreSQL with exclusion constraints on a partitioned table. */
const EXCLUSION_POSTGRES = 17;

/** OKM1932 when the new parent takes an exclusion constraint and the server cannot hold one. */
async function guardExclusion(
  connection: DriverConnection,
  statements: readonly string[],
): Promise<void> {
  const name = statements.flatMap((statement) => EXCLUSION.exec(statement)?.[1] ?? [])[0];
  if (name === undefined) return;
  const result = await connection.execute("select current_setting('server_version_num')");
  const major = Math.floor(Number(result.rows[0]?.[0] ?? 0) / 10_000);
  if (major >= EXCLUSION_POSTGRES) return;
  throw new OkmError(
    "OKM1932",
    `Exclusion constraint ${name} cannot be on a partitioned table: that needs PostgreSQL ${String(EXCLUSION_POSTGRES)}, and the server is PostgreSQL ${String(major)}. Nothing was locked.`,
    {
      fix: {
        summary: `Upgrade the server to PostgreSQL ${String(EXCLUSION_POSTGRES)}, or remove the exclusion constraint, or keep the table plain.`,
      },
    },
  );
}

/**
 * Refuses a conversion before it takes its lock: rows that would not fit the partition it
 * attaches, or an exclusion constraint the server cannot put on the parent.
 *
 * Either one throws OKM1932 before the conversion transaction begins.
 *
 * @param connection - The apply connection, outside the conversion transaction
 * @param statements - Step text, including the marker comment
 */
export async function guardPartitionRows(
  connection: DriverConnection,
  statements: readonly string[],
): Promise<void> {
  await guardExclusion(connection, statements);
  for (const statement of statements) {
    const match = MARKER.exec(statement);
    const table = match?.[1];
    const where = match?.[2]?.trim();
    if (table === undefined || where === undefined || where === "false") continue;
    const result = await connection.execute(`select count(*)::text from ${table} where ${where}`);
    const count = Number(result.rows[0]?.[0] ?? 0);
    if (count > 0) {
      throw new OkmError(
        "OKM1932",
        `Table ${table} has ${String(count)} rows outside the partition it would become. Nothing was locked.`,
        {
          fix: { summary: conversionRowsFix(where) },
        },
      );
    }
  }
}
