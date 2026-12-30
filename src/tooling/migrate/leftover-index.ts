/**
 * Indexes of a partitioned table that a migration was recorded to drop and did not.
 *
 * 0.12.4 wrote `drop index concurrently` for one. PostgreSQL refuses that, and the probe then read
 * the index as gone, so `okm_history` has the step and the database has the index. The snapshots
 * agree with the schema, so only the target shows it. `okm generate` reads it here and plans the
 * drop again.
 */

import { ddlStep } from "../../dialects/ddl-step.js";
import { dropPartitionedIndex } from "../../dialects/pg/partition-index.js";
import { quoteLiteral } from "../../dialects/pg/quote.js";
import { strictestClass } from "./classify.js";
import { readOnlyTarget } from "./data-probe.js";
import type { StoredMigration } from "./files.js";
import { asMigrationRole } from "./as-role.js";
import { ledgerExists, ledgerTables } from "./ledger.js";
import { parseCreateIndex, parseDropIndex } from "./pg-probe.js";
import type { MigrationPlan } from "./plan.js";

type Leftover = { readonly schema: string; readonly name: string };

/** Concurrent drops that no later step of the files creates or drops the same index after. */
function lastDrops(
  migrations: readonly Pick<StoredMigration, "id" | "steps">[],
  schema: string,
): readonly (Leftover & { readonly id: string; readonly step: number })[] {
  const found = new Map<string, Leftover & { readonly id: string; readonly step: number }>();
  for (const { id, steps } of migrations) {
    for (const [step, { sql }] of steps.entries()) {
      const target = parseDropIndex(sql) ?? parseCreateIndex(sql);
      if (target === undefined) continue;
      const index = { schema: target.schema ?? schema, name: target.name };
      const key = JSON.stringify([index.schema, index.name]);
      if (/^\s*drop\s+index\s+concurrently\b/i.test(sql)) found.set(key, { ...index, id, step });
      else found.delete(key);
    }
  }
  return [...found.values()];
}

/**
 * The plan, starting with a drop of each index that is still there.
 *
 * The drop has `if exists`: a database built from the snapshot, and the replay of
 * `okm migrate verify`, do not have the index.
 *
 * @param plan - The plan from the snapshots
 * @param target - Target URL, catalog schema, and the migration role
 * @param migrations - Every migration file, in run order
 * @returns The same plan when no index is left, or when the target cannot be reached
 */
export async function withLeftoverDrops(
  plan: MigrationPlan,
  target: { readonly url: string; readonly schema: string; readonly role?: string },
  migrations: readonly Pick<StoredMigration, "id" | "steps">[],
): Promise<MigrationPlan> {
  const { url, schema } = target;
  const drops = lastDrops(migrations, schema);
  if (drops.length === 0) return plan;
  const { history } = ledgerTables(schema);
  const left = await readOnlyTarget(url, schema, [], (query) =>
    asMigrationRole(query, target.role, async () => {
      await query("savepoint okm_leftover");
      try {
        const [present] = await query(`select ${ledgerExists(history)}`);
        if (present?.[0] !== "true") return [];
        const rows = await query(
          `select want.schema, want.name
           from json_to_recordset(${quoteLiteral(JSON.stringify(drops))}::json)
             as want(schema text, name text, id text, step int)
           join pg_namespace n on n.nspname = want.schema
           join pg_class c on c.relnamespace = n.oid and c.relname = want.name and c.relkind = 'I'
           join ${history} h on h.migration_id = want.id and h.step_index = want.step
           order by 1, 2`,
        );
        return rows.map(([home, name]) => ({ schema: home ?? schema, name: name ?? "" }));
      } catch (error) {
        await query("rollback to savepoint okm_leftover");
        throw error;
      }
    }),
  );
  if (left === "unreachable" || left.length === 0) return plan;
  const steps = [
    ...left.map((index) => {
      const { sql, kind, lock } = dropPartitionedIndex(index.schema, index.name, true);
      return ddlStep(sql, kind, "ddl", lock);
    }),
    ...plan.steps,
  ];
  return { ...plan, steps, class: strictestClass(steps.map((step) => step.class)) };
}
