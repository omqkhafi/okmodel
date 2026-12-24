/**
 * Row-security enable and force steps for a migration.
 *
 * Generated tenant policies already carry enable and force in their own
 * SQL. This plans the toggle for every other table. The planner file does
 * not import the Postgres dialect.
 */

import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";
import { requireLowered } from "../../dialects/ddl.js";
import { ddlStep } from "../../dialects/ddl-step.js";
import { createsRowSecurity, rlsStateOf, rlsTables, rlsTogglePlan } from "../../dialects/pg/ddl.js";
import type { PlanStep } from "./plan.js";

const OFF = { enable: false, force: false } as const;

/**
 * Enable and force steps that the generated policy SQL does not already cover.
 *
 * @param before - Previous catalog objects
 * @param after - Next catalog
 * @param beforeBy - Previous objects by identity
 * @param afterBy - Next objects by identity
 * @param createKeys - Objects this plan creates
 * @param dropKeys - Objects this plan drops
 * @param droppedTables - Tables this plan drops. Their row security goes with them
 * @param schema - Schema name
 * @param homes - Schema of each table that lives outside `schema`, by table name
 * @returns The toggle steps
 */
export function rlsToggleSteps(
  before: readonly CatalogObject[],
  after: Catalog,
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  createKeys: ReadonlySet<string>,
  dropKeys: ReadonlySet<string>,
  droppedTables: ReadonlySet<string>,
  schema: string,
  homes: ReadonlyMap<string, string> = new Map(),
): readonly PlanStep[] {
  const tables = new Set([...rlsTables(before), ...rlsTables(after.objects)]);
  const covered = legacyRlsTables(beforeBy, afterBy, createKeys, dropKeys);
  const steps: PlanStep[] = [];
  for (const table of tables) {
    if (covered.has(table)) continue;
    const planned = rlsTogglePlan(
      table,
      homes.get(table) ?? schema,
      // A table this plan drops starts again from off, so one it creates again is turned on.
      droppedTables.has(table) ? OFF : rlsStateOf(before, table),
      rlsStateOf(after.objects, table),
    );
    for (const item of planned) {
      steps.push(
        ...requireLowered([ddlStep(item.sql, item.kind, "ddl", "ACCESS EXCLUSIVE", true, [table])]),
      );
    }
  }
  return steps;
}

function legacyRlsTables(
  beforeBy: ReadonlyMap<string, CatalogObject>,
  afterBy: ReadonlyMap<string, CatalogObject>,
  createKeys: ReadonlySet<string>,
  dropKeys: ReadonlySet<string>,
): Set<string> {
  const tables = new Set<string>();
  for (const [key, object] of [...beforeBy, ...afterBy]) {
    if (!createsRowSecurity(object)) continue;
    const creating = createKeys.has(key) && afterBy.get(key) === object;
    const dropping = dropKeys.has(key) && beforeBy.get(key) === object;
    if (creating || dropping) tables.add(object.identity.parent.name);
  }
  return tables;
}
