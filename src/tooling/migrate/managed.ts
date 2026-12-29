/**
 * Tables OKModel owns: `okm_meta`, `okm_history`, `okm_backfill`, and `okm_steps`.
 *
 * Apply creates them. They are not part of the author schema. Plan, push,
 * check, doctor, and pull omit them, so a diff neither drops them nor
 * creates them and pull does not write them. `okm_steps` holds a committed step only while it is in
 * flight or broken.
 */

import type { Catalog, CatalogObject } from "../../contracts/catalog/types.js";
import { quoteIdent } from "../../dialects/pg/quote.js";
import { ledgerTables } from "./ledger.js";

/** The four ledger tables, by name. */
export const MANAGED_TABLES: ReadonlySet<string> = new Set([
  "okm_meta",
  "okm_history",
  "okm_backfill",
  "okm_steps",
]);

/**
 * Grants the migration role the writes apply needs on its own tables.
 *
 * `okm_steps` also needs `DELETE`: that row is removed in the transaction
 * that inserts `okm_history`.
 *
 * @param role - Migration role name
 * @param schema - Schema that holds the ledger
 * @returns Statements, in order
 */
export function migrationJournalGrants(role: string, schema: string): readonly string[] {
  const quoted = quoteIdent(role);
  const ledger = ledgerTables(schema);
  return [
    `grant select, insert, update on ${ledger.meta}, ${ledger.history}, ${ledger.backfill}, ${ledger.steps} to ${quoted}`,
    `grant delete on ${ledger.steps} to ${quoted}`,
  ];
}

/**
 * Removes the migration history tables and the objects that belong to them.
 *
 * A catalog that has neither is returned as itself.
 *
 * @param source - Catalog about to be diffed or diagnosed
 * @returns The catalog without OKModel's own tables
 */
export function omitManagedObjects(source: Catalog): Catalog {
  return omitWhere(
    source,
    (object) => belongsTo(object, MANAGED_TABLES) || managedSequences(object),
  );
}

/**
 * Removes named tables and the columns, indexes, constraints, triggers, and grants on them.
 *
 * @param source - Catalog about to be diffed
 * @param names - SQL table names to leave out
 * @returns The catalog without those tables. A catalog with none of them is returned as itself
 */
export function omitTables(source: Catalog, names: ReadonlySet<string>): Catalog {
  if (names.size === 0) return source;
  return omitWhere(source, (object) => belongsTo(object, names));
}

function omitWhere(source: Catalog, drop: (object: CatalogObject) => boolean): Catalog {
  let dropped = false;
  const objects: CatalogObject[] = [];
  for (const object of source.objects) {
    if (drop(object)) {
      dropped = true;
      continue;
    }
    objects.push(object);
  }
  if (!dropped) return source;
  return { version: source.version, objects };
}

/** Whether the object is one of `names` or hangs off one. */
function belongsTo(object: CatalogObject, names: ReadonlySet<string>): boolean {
  switch (object.kind) {
    case "table":
    case "view":
    case "materializedView":
      return names.has(object.identity.name);
    case "column":
    case "index":
    case "constraint":
    case "trigger":
      return names.has(object.identity.parent.name);
    case "grant": {
      const target = object.identity.object;
      if (target.kind === "namespace" || target.kind === "sequence" || target.kind === "function") {
        return false;
      }
      return names.has(target.name);
    }
    default:
      return false;
  }
}

/** The sequences of the ledger tables, and grants on them. */
function managedSequences(object: CatalogObject): boolean {
  if (object.kind === "sequence") return managedSequence(object.identity.name);
  if (object.kind !== "grant") return false;
  const target = object.identity.object;
  return (target.kind === "sequence" || target.kind === "function") && managedSequence(target.name);
}

function managedSequence(name: string): boolean {
  return (
    name === "okm_meta" ||
    name === "okm_history" ||
    name === "okm_backfill" ||
    name === "okm_steps" ||
    name.startsWith("okm_meta_") ||
    name.startsWith("okm_history_") ||
    name.startsWith("okm_backfill_") ||
    name.startsWith("okm_steps_")
  );
}
