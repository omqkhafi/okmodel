/**
 * Migration files on disk: SQL from {@link formatPlan} plus the catalog hash.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { catalogHash, parseCatalog, startupCatalog } from "../../contracts/catalog/document.js";
import { OkmError } from "../../contracts/error.js";
import { parsePlan, type MigrationPlan, type PlanStep } from "./plan.js";
import { assertMigrationSteps, prepareMigrationText } from "./text.js";

/** One migration the applier can run and resume. */
export type StoredMigration = {
  readonly id: string;
  readonly catalogHash: string;
  /**
   * The hash written before D208, which counted roles and grants.
   *
   * Set only when the catalog has them. Apply moves a stored copy of it to
   * {@link StoredMigration.catalogHash}.
   */
  readonly legacyHash?: string;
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
    const startup = startupCatalog(stored);
    const hash = catalogHash(startup);
    migrations.push(
      startup === stored
        ? { id, catalogHash: hash, steps }
        : { id, catalogHash: hash, legacyHash: catalogHash(stored), steps },
    );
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
    catalog: parseCatalog(readFileSync(join(directory, `${last.id}.catalog.json`), "utf8")),
  };
}
