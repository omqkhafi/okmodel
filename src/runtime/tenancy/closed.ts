/**
 * `unscoped: false`: the tables no `unscoped()` call may read or write.
 *
 * `columnTenancy()` and `compositeTenancy()` hold the rule through this file.
 */

import { definition } from "../../dialects/pg/misuse.js";
import type { AnyTable } from "../../dialects/pg/table.js";
import type { TenantCall } from "../../dialects/pg/tenancy.js";
import { refuseHatch } from "./refuse.js";

/**
 * Collects a schema's closed tables and refuses `unscoped()` on them.
 *
 * @returns `closed`, the set `readSql()` reads off the tenancy, `collect` for `rewrite`,
 * and `refuse` for `predicate`
 */
export function closedTables(): {
  readonly closed: ReadonlySet<string>;
  collect(tables: readonly AnyTable[], tenants: ReadonlySet<string>): void;
  refuse(table: string, scope: TenantCall | undefined): void;
} {
  const closed = new Set<string>();
  return {
    closed,
    collect(tables, tenants) {
      closed.clear();
      for (const item of tables) {
        if ((item.options as { readonly unscoped?: unknown } | undefined)?.unscoped !== false) {
          continue;
        }
        if (!tenants.has(item.name)) {
          definition(
            `Table ${item.name} sets unscoped: false, and the table is not a tenant table. Only a tenant table has an unscoped read to forbid.`,
          );
        }
        closed.add(item.name);
      }
    },
    refuse(table, scope) {
      if (scope === undefined || !("unscoped" in scope) || !closed.has(table)) return;
      refuseClosed(table);
    },
  };
}

/**
 * The refusal of `unscoped()` on a table that is `unscoped: false`.
 *
 * @param table - Model name of the table
 */
export function refuseClosed(table: string): never {
  refuseHatch(
    `Table ${table} is declared unscoped: false, so unscoped() cannot read or write it.`,
    "Use for({ ... }) to read this table as one tenant.",
    { hatch: "unscoped" },
    table,
  );
}
