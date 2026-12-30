/**
 * Row-security steps for a migration: the enable and force toggles, and the statements that stay
 * in one transaction while a policy is away.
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

// The planner asks this and imports no dialect of its own.
export { createsRowSecurity };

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

/** What waits for an index or a constraint that is built outside the transaction. */
const WAITS =
  /^(?:alter table .*\b(?:add constraint|validate constraint|drop constraint|set not null)\b|comment on (?:index|constraint)\b)/is;

/**
 * Keeps the statements between the drop and the create of a policy in one transaction.
 *
 * Apply commits before a statement that cannot run in a transaction, and a stop there would leave
 * the table with its policy away. A concurrent index drop moves before the drop of the policy.
 * The other such statements, and what waits for them, move after the create.
 *
 * @param steps - The plan
 * @param away - Statements that drop a policy the plan creates again
 * @param back - Statements that create it
 * @returns The plan, unchanged when nothing commits in between
 */
export function keepTogether(
  steps: readonly PlanStep[],
  away: readonly PlanStep[],
  back: readonly PlanStep[],
): PlanStep[] {
  const first = steps.findIndex((step) => away.includes(step));
  const last = steps.findLastIndex((step) => back.includes(step));
  if (first < 0 || last < first) return [...steps];
  const ahead: PlanStep[] = [];
  const held: PlanStep[] = [];
  const behind: PlanStep[] = [];
  for (const step of steps.slice(first, last + 1)) {
    const commits = !step.transactional || step.backfill !== undefined;
    if (commits && step.kind?.startsWith("drop-index") === true) ahead.push(step);
    else if (commits || (behind.length > 0 && WAITS.test(step.sql))) behind.push(step);
    else held.push(step);
  }
  return [...steps.slice(0, first), ...ahead, ...held, ...behind, ...steps.slice(last + 1)];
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
