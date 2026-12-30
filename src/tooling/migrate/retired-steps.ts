/**
 * The steps of a migration that act on one retired partition only.
 *
 * A migration file is the same for every database. One of them may still have the partition
 * attached, and another may have detached or dropped it with `retain`. The file names the
 * partition in both, so apply reads each statement against what this database recorded, and
 * records a step on a retired partition as done without running it.
 */

import type { StoredMigration } from "./files.js";
import { keyStepTarget } from "./pg-probe.js";
import { readUnattached, type RetiredRun } from "./retired.js";
import { stepId } from "./step-engine.js";

/** The retired partition of each step to skip, by {@link stepId}. */
export type RetiredSteps = ReadonlyMap<string, string>;

/**
 * Finds the steps to skip on this database.
 *
 * Only a recorded child that is not attached now is retired. An index is matched by the table it
 * is on: a `create index` in these files, or an index the detached table still has.
 *
 * @param run - Runs a statement on the target
 * @param namespaces - Schemas from `catalogNamespaces`, the catalog schema first
 * @param migrations - Every migration of the run
 * @returns The steps, applied ones included. Empty when no child is retired
 */
export async function retiredSteps(
  run: RetiredRun,
  namespaces: readonly [string, ...string[]],
  migrations: readonly Pick<StoredMigration, "id" | "steps">[],
): Promise<RetiredSteps> {
  const found = new Map<string, string>();
  const unattached = await readUnattached(run, namespaces);
  if (unattached.length === 0) return found;
  const key = (schema: string | undefined, name: string): string =>
    JSON.stringify([schema ?? namespaces[0], name]);
  const tables = new Map(unattached.map((child) => [key(child.schema, child.name), child.name]));
  const indexes = new Map(
    unattached.flatMap((child) =>
      child.indexes.map((index) => [key(child.schema, index), child.name] as const),
    ),
  );
  for (const migration of migrations) {
    for (const [index, step] of migration.steps.entries()) {
      const target = keyStepTarget(step.sql);
      if (target === undefined) continue;
      const child = (target.on === "table" ? tables : indexes).get(key(target.schema, target.name));
      if (child === undefined) continue;
      found.set(stepId(migration.id, index), child);
      if (target.on === "table" && target.index !== undefined) {
        indexes.set(key(target.schema, target.index), child);
      }
    }
  }
  return found;
}
