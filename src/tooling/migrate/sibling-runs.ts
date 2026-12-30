/**
 * Which sibling migration ran on which target.
 *
 * `okm generate` and `okm doctor` name the file to delete when two files share
 * a number. The file that already ran on a target is the one to keep, so both
 * read each configured target's `okm_history`. The read is optional (D329): a
 * target that does not answer is named in `unread`, and the message says the
 * file to keep is not confirmed instead of guessing from the name order.
 */

import { quoteLiteral } from "../../dialects/pg/quote.js";
import { asMigrationRole } from "./as-role.js";
import { ledgerTables } from "./ledger.js";
import { catalogNamespace } from "./export.js";
import { OPTIONAL_CONNECT_SECONDS } from "./optional-read.js";
import { listTargets } from "./policy.js";
import type { MigrateConfig } from "./config.js";
import type { SiblingRuns } from "./siblings.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let driverUrlModule: Promise<typeof import("./driver-url.js")> | undefined;
let postgresModule: Promise<typeof import("postgres")> | undefined;

/**
 * Reads the ledger ids of every configured target that answers.
 *
 * A target whose history table does not exist answers: nothing ran there. A
 * target that does not connect, or does not answer in time, is `unread`.
 *
 * @param config - Loaded config
 * @returns Ledger ids per answering target, and the names of the others
 */
export async function readSiblingRuns(config: MigrateConfig): Promise<SiblingRuns> {
  const runs = new Map<string, ReadonlySet<string>>();
  const unread: string[] = [];
  const history = ledgerTables(catalogNamespace(config)).history;
  for (const target of listTargets(config)) {
    try {
      const [{ driverUrl }, postgres] = await Promise.all([
        (driverUrlModule ??= import("./driver-url.js")),
        (postgresModule ??= import("postgres")),
      ]);
      const sql = postgres.default(driverUrl(target.url), {
        max: 1,
        connect_timeout: OPTIONAL_CONNECT_SECONDS,
        connection: { statement_timeout: OPTIONAL_CONNECT_SECONDS * 1000 },
        idle_timeout: 1,
        onnotice: () => {},
      });
      try {
        const present = await sql.unsafe<{ found: boolean }[]>(
          `select to_regclass(${quoteLiteral(history)}) is not null as found`,
        );
        if (present[0]?.found !== true) {
          runs.set(target.name, new Set());
          continue;
        }
        const rows = await asMigrationRole(
          (text) => sql.unsafe(text),
          config.roles?.migration.name,
          async () =>
            await sql.unsafe<{ migration_id: string }[]>(
              `select distinct migration_id from ${history}`,
            ),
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
      // The read only sharpens a message. The message names the target it could not read.
      unread.push(target.name);
    }
  }
  return { ran: runs, unread };
}
