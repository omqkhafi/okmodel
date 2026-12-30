/**
 * The `.okm` catalog finding `okm doctor` prints.
 *
 * The live schema comparison stays on `okm check`. This line is the catalog
 * the app starts with when it belongs to a migration the database never
 * applied, which `connect()` reports as OKM1520.
 */

import { existsSync, readFileSync } from "node:fs";

import { open } from "../../adapters/pg/postgresjs.js";
import { driverUrl } from "./driver-url.js";
import { catalogNamespace } from "./export.js";
import { asMigrationRole } from "./as-role.js";
import { ledgerTables } from "./ledger.js";
import { finishQuiet } from "./lost.js";
import { projectPath } from "./paths.js";
import type { TargetRecord } from "./policy.js";
import type { openProject } from "./project.js";

type Opened = Awaited<ReturnType<typeof openProject>>;

/**
 * The catalog line for one reachable target.
 *
 * @param opened - The loaded project
 * @param target - The target the other doctor checks used
 * @returns A line ending in a newline, or `""` when the catalog matches
 */
export async function doctorCatalogText(opened: Opened, target: TargetRecord): Promise<string> {
  return staleCatalog(opened, target);
}

async function staleCatalog(opened: Opened, target: TargetRecord): Promise<string> {
  const file = projectPath(opened.cwd, `${opened.config.out ?? ".okm"}/catalog.hash`);
  if (!existsSync(file)) return "";
  const hash = readFileSync(file, "utf8").trim();
  const pool = open({ url: driverUrl(target.url), max: 1 });
  try {
    const ledger = ledgerTables(catalogNamespace(opened.config));
    const applied = await asMigrationRole(
      (text) => pool.execute(text),
      opened.config.roles?.migration.name,
      async () => {
        const meta = await pool.execute(
          `select catalog_hash from ${ledger.meta} where id = 'head'`,
        );
        const head = meta.rows[0]?.[0];
        if (head === undefined || head === null || head === hash) return true;
        const history = await pool.execute(
          `select 1 from ${ledger.history} where catalog_hash = $1 limit 1`,
          [hash],
        );
        return history.rows.length > 0;
      },
    );
    if (applied) return "";
    return "catalog: .okm/catalog.hash belongs to a migration that is not applied or not on disk, so connect() fails with OKM1520. Run okm migrate apply if a migration is pending. Otherwise run okm build.\n";
  } catch {
    // No okm_meta: nothing has been applied, and the other checks say so.
    return "";
  } finally {
    await finishQuiet(() => pool.close());
  }
}
