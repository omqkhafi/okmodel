/**
 * `okm doctor` database findings that `okm check` also reports.
 *
 * Two findings, each only when the target answers: the live schema differs
 * from the schema file (the comparison `okm check` runs), and the `.okm`
 * catalog the app starts with belongs to a migration the database never
 * applied, which `connect()` reports as OKM1520.
 */

import { existsSync, readFileSync } from "node:fs";

import { open } from "../../adapters/pg/postgresjs.js";
import { OkmError } from "../../contracts/error.js";
import { assertAuthorDrift } from "./drift.js";
import { driverUrl } from "./driver-url.js";
import { catalogNamespace } from "./export.js";
import { ledgerTables } from "./ledger.js";
import { finishQuiet } from "./lost.js";
import { projectPath } from "./paths.js";
import type { InvokeFlags, TargetRecord } from "./policy.js";
import { unpulledKeys, readUnpulled } from "./unpulled.js";
import type { openProject } from "./project.js";
import { noMetaComparisonNotice } from "./server-requirements.js";

type Opened = Awaited<ReturnType<typeof openProject>>;

/**
 * The findings for one reachable target.
 *
 * @param opened - The loaded project
 * @param target - The target the other doctor checks used
 * @param flags - Invocation flags
 * @returns Lines ending in a newline, or `""` when there is nothing to report
 */
export async function doctorDriftText(
  opened: Opened,
  target: TargetRecord,
  flags?: InvokeFlags,
): Promise<string> {
  return `${await schemaDrift(opened, target, flags)}${await staleCatalog(opened, target)}`;
}

async function schemaDrift(
  opened: Opened,
  target: TargetRecord,
  flags: InvokeFlags | undefined,
): Promise<string> {
  try {
    const drift = await assertAuthorDrift(
      target.url,
      opened.built.catalog,
      opened.config.roles,
      flags?.allowPooler === true || opened.config.allowPooler === true,
      unpulledKeys(readUnpulled(opened.cwd)),
      opened.previous,
    );
    return drift.compared ? "" : noMetaComparisonNotice();
  } catch (error) {
    // Anything but drift is a connection or a refusal the other checks already report.
    if (!(error instanceof OkmError) || error.code !== "OKM1520") return "";
    return `drift: ${error.message}\n${error.fix.summary}\n`;
  }
}

async function staleCatalog(opened: Opened, target: TargetRecord): Promise<string> {
  const file = projectPath(opened.cwd, `${opened.config.out ?? ".okm"}/catalog.hash`);
  if (!existsSync(file)) return "";
  const hash = readFileSync(file, "utf8").trim();
  const pool = open({ url: driverUrl(target.url), max: 1 });
  try {
    const ledger = ledgerTables(catalogNamespace(opened.config));
    const meta = await pool.execute(`select catalog_hash from ${ledger.meta} where id = 'head'`);
    const head = meta.rows[0]?.[0];
    if (head === undefined || head === null || head === hash) return "";
    const history = await pool.execute(
      `select 1 from ${ledger.history} where catalog_hash = $1 limit 1`,
      [hash],
    );
    if (history.rows.length > 0) return "";
    return "catalog: .okm/catalog.hash belongs to a migration that is not applied or not on disk, so connect() fails with OKM1520. Run okm migrate apply if a migration is pending. Otherwise run okm build.\n";
  } catch {
    // No okm_meta: nothing has been applied, and the other checks say so.
    return "";
  } finally {
    await finishQuiet(() => pool.close());
  }
}
