/**
 * Which sibling migration ran on which target.
 *
 * `okm generate` and `okm doctor` name the file to delete when two files share
 * a number. The file that already ran on a target is the one to keep, so both
 * read each configured target's `okm_history`. The read is optional (D329): a
 * target that does not answer, for any reason, is left out and the name order
 * decides.
 */

import { ledgerTables } from "./ledger.js";
import { catalogNamespace } from "./export.js";
import { OPTIONAL_CONNECT_SECONDS } from "./optional-read.js";
import { listTargets } from "./policy.js";
import type { MigrateConfig } from "./config.js";
import type { SiblingRuns } from "./siblings.js";

/**
 * Reads the ledger ids of every configured target that answers.
 *
 * @param config - Loaded config
 * @returns Ledger ids per target. A provision mark counts as the id it names
 */
export async function readSiblingRuns(config: MigrateConfig): Promise<SiblingRuns> {
  const runs = new Map<string, ReadonlySet<string>>();
  const history = ledgerTables(catalogNamespace(config)).history;
  for (const target of listTargets(config)) {
    try {
      const [{ driverUrl }, postgres] = await Promise.all([
        import("./driver-url.js"),
        import("postgres"),
      ]);
      const sql = postgres.default(driverUrl(target.url), {
        max: 1,
        connect_timeout: OPTIONAL_CONNECT_SECONDS,
        idle_timeout: 1,
        onnotice: () => {},
      });
      try {
        const present = await sql.unsafe<{ found: boolean }[]>(
          `select to_regclass('${history.replaceAll("'", "''")}') is not null as found`,
        );
        if (present[0]?.found !== true) continue;
        const rows = await sql.unsafe<{ migration_id: string }[]>(
          `select distinct migration_id from ${history}`,
        );
        runs.set(
          target.name,
          new Set(
            rows.map(
              (row) =>
                /^(?:provisioned|baselined)@(.+)$/.exec(row.migration_id)?.[1] ?? row.migration_id,
            ),
          ),
        );
      } finally {
        await sql.end({ timeout: 5 }).catch(() => undefined);
      }
    } catch {
      // The read only sharpens a message. Any failure leaves the target out.
    }
  }
  return runs;
}
