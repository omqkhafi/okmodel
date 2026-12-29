/**
 * Migration files on disk: SQL from {@link formatPlan} plus the catalog hash.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { catalogHash, parseCatalog, startupHash } from "../../contracts/catalog/document.js";
import { OkmError } from "../../contracts/error.js";
import { declaredTablesOf, type DeclaredTables } from "./ledger.js";
import { parsePlan, type MigrationPlan, type PlanStep } from "./plan.js";
import { recordedOwners, replayOwners, withOwners, type Owners } from "./sequence-owners.js";
import { assertMigrationSteps, prepareMigrationText } from "./text.js";

/** One migration the applier can run and resume. */
export type StoredMigration = {
  readonly id: string;
  readonly catalogHash: string;
  /**
   * The hash written before D208, which counted roles and grants.
   *
   * Set only when it is another hash than {@link StoredMigration.catalogHash}. Apply moves a
   * stored copy of it to that one, which is a history repair.
   */
  readonly legacyHash?: string;
  /** The tables the snapshot declares, recorded when the migration finishes. */
  readonly tables?: DeclaredTables;
  readonly steps: readonly PlanStep[];
};

/**
 * Loads `*.sql` migrations and the sibling catalog snapshot.
 *
 * Files are applied in name order. A SQL file without its catalog is refused.
 *
 * @param directory - Migrations directory. Missing means there are none
 * @returns Migrations in apply order
 */
export function loadMigrations(directory: string): readonly StoredMigration[] {
  if (!existsSync(directory)) return [];
  const names = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const migrations: StoredMigration[] = [];
  for (const file of names) {
    const id = file.slice(0, -".sql".length);
    const catalogPath = join(directory, `${id}.catalog.json`);
    if (!existsSync(catalogPath)) {
      throw new OkmError("invalid", `Migration ${id} is missing its catalog snapshot.`, {
        fix: {
          summary: "Generate the migration again so the SQL and the catalog are written together.",
        },
      });
    }
    const plan = readMigrationPlan(join(directory, file));
    const stored = parseCatalog(readFileSync(catalogPath, "utf8"));
    const steps = plan.steps.length === 0 ? [CATALOG_ONLY_STEP] : plan.steps;
    const hash = startupHash(stored);
    // The two catalogs can be two objects with one hash: `uses` is in neither hash.
    const legacyHash = catalogHash(stored);
    const tables = declaredTablesOf(stored);
    migrations.push({
      id,
      catalogHash: hash,
      ...(legacyHash === hash ? {} : { legacyHash }),
      tables,
      steps,
    });
  }
  return migrations;
}

/**
 * The one step a migration with no SQL runs.
 *
 * A change to the stored catalog alone, such as a partition rule, has no
 * statement. The step records the migration in `okm_history` and moves the hash
 * in `okm_meta`, so the database and the snapshot agree.
 */
const CATALOG_ONLY_STEP: PlanStep = {
  sql: "select 1",
  class: "expand",
  action: "ddl",
  lock: "none",
  transactional: true,
};

/**
 * Refuses a migration whose `-- class:` value is not expand, contract, or unclassified.
 *
 * A file the parser refuses for any other reason is left for the command that
 * reads it. `okm check` calls this before it lists allows, so OKM1953 is not
 * swallowed.
 *
 * @param directory - Migrations directory. Missing means there are none
 */
export function assertKnownClasses(directory: string): void {
  if (!existsSync(directory)) return;
  const names = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of names) {
    try {
      readMigrationPlan(join(directory, file));
    } catch (error) {
      if (error instanceof OkmError && error.code === "OKM1953") throw error;
    }
  }
}

/**
 * Reads one migration SQL file.
 *
 * Line endings and a UTF-8 BOM are normalized. A non-empty file with no steps
 * and no `-- no steps` line is refused.
 *
 * @param path - `*.sql` path
 * @returns The plan
 */
export function readMigrationPlan(path: string): MigrationPlan {
  const text = prepareMigrationText(readFileSync(path, "utf8"), path);
  const plan = parsePlan(text, path);
  assertMigrationSteps(text, plan.steps.length, path);
  return plan;
}

/**
 * One migration's catalog snapshot, with the owner of every sequence. A snapshot
 * written without them gets what the statements up to it did.
 *
 * @param directory - Migrations directory
 * @param id - Migration id
 */
export function readSnapshot(directory: string, id: string): ReturnType<typeof parseCatalog> {
  const stored = parseCatalog(readFileSync(join(directory, `${id}.catalog.json`), "utf8"));
  if (recordedOwners(stored) !== undefined) return stored;
  const owners: Owners = new Map();
  for (const file of readdirSync(directory).sort()) {
    if (!file.endsWith(".sql") || file.slice(0, -".sql".length) > id) continue;
    replayOwners(owners, readMigrationPlan(join(directory, file)).steps);
  }
  return withOwners(stored, owners);
}

/**
 * Loads the last migration's catalog, which is the head snapshot.
 *
 * @param directory - Migrations directory
 * @returns The last file, or `undefined` when there are none
 */
export function loadHeadSnapshot(directory: string):
  | {
      readonly id: string;
      readonly catalogHash: string;
      readonly catalog: ReturnType<typeof parseCatalog>;
    }
  | undefined {
  const migrations = loadMigrations(directory);
  const last = migrations.at(-1);
  if (last === undefined) return undefined;
  return {
    id: last.id,
    catalogHash: last.catalogHash,
    catalog: readSnapshot(directory, last.id),
  };
}

/**
 * The migration snapshot with a catalog hash, which shows what a ledger at that hash declared.
 *
 * @param directory - Migrations directory. Missing means there are none
 * @param hash - A catalog hash, such as the one in the head row
 */
export function snapshotByHash(
  directory: string,
  hash: string,
): ReturnType<typeof parseCatalog> | undefined {
  if (!existsSync(directory)) return undefined;
  for (const file of readdirSync(directory)) {
    if (!file.endsWith(".catalog.json")) continue;
    const stored = parseCatalog(readFileSync(join(directory, file), "utf8"));
    if (startupHash(stored) === hash || catalogHash(stored) === hash) return stored;
  }
  return undefined;
}
