/**
 * `provision({ target, cwd })` for one configured target (D198).
 *
 * Same rules as `okm migrate apply` on an empty target, including
 * {@link assertTargetPolicy}. A target that is not empty is OKM1851.
 * Tenant registry creation is M5.
 */

import { projectContext, projectPath } from "./paths.js";

import { OkmError } from "../../contracts/error.js";
import { closedKeys, refuseValue } from "../../contracts/option.js";
import type { MigrateOptions } from "./api.js";
import { loadHeadSnapshot, loadMigrations } from "./files.js";
import { assertTargetPolicy, selectTarget } from "./policy.js";
import { loadBuiltSchema, loadConfig } from "./project.js";
import { readReference } from "./reference.js";
import { headTenancyRecord } from "./tenancy-record.js";
import { otherMetaReaders } from "./ledger.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let applyModule: Promise<typeof import("./apply.js")> | undefined;

/** Keys of {@link ProvisionOptions}. `project` is the old name of `cwd`. */
const PROVISION = ["cwd", "config", "target", "allowProtected", "allowPooler"];
const PROJECT_IS_CWD = { project: "cwd" };

/**
 * Options for {@link provision}.
 *
 * `cwd` and `config` are the same keys as {@link MigrateOptions}.
 */
export type ProvisionOptions = Pick<
  MigrateOptions,
  "cwd" | "config" | "target" | "allowProtected" | "allowPooler"
>;

/**
 * Provisions one configured target from the head snapshot.
 *
 * The target must be empty. Reference rows are inserted if missing. History
 * records `provisioned@<migration id>` and no migration step. A string in the
 * old position is OKM1120.
 *
 * @param options - Target, working directory, config path, and protection
 * @returns The same text `okm migrate apply` prints for that run
 */
export async function provision(options: ProvisionOptions = {}): Promise<string> {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue(
      "provision()",
      "the arguments",
      options,
      'Pass provision({ target: "prod", cwd }).',
    );
  }
  closedKeys("provision()", options, PROVISION, undefined, PROJECT_IS_CWD);
  const allowProtected = booleanFlag(options.allowProtected, "allowProtected");
  const allowPooler = booleanFlag(options.allowPooler, "allowPooler");
  const project = projectContext(options.cwd ?? process.cwd(), options.config);
  const { cwd } = project;
  const config = await loadConfig(project);
  const selected = selectTarget(config, options.target);
  assertTargetPolicy(selected, "provision", allowProtected);
  const directory = projectPath(cwd, config.migrations ?? "migrations");
  const migrations = loadMigrations(directory);
  const head = loadHeadSnapshot(directory);
  if (head === undefined) {
    throw new OkmError("invalid", "There is no head snapshot to provision.", {
      fix: { summary: "Run okm generate before provision." },
    });
  }
  const built = await loadBuiltSchema(cwd, config);
  const tenancy = headTenancyRecord(built, config, head.catalogHash);
  const { applyTarget, backfillTiming } = await (applyModule ??= import("./apply.js"));
  const report = await applyTarget({
    url: selected.url,
    target: selected.name,
    protected: selected.protected,
    allowPooler: allowPooler || config.allowPooler === true,
    ...backfillTiming(config.backfill),
    migrations,
    ...(built.session?.keys !== undefined ? { sessionKeys: built.session.keys() } : {}),
    directoryComplete: true,
    ...(tenancy === undefined ? {} : { tenancy }),
    snapshot: {
      catalog: head.catalog,
      migrationId: head.id,
      catalogHash: head.catalogHash,
      reference: readReference(built.tables, built.casing, head.catalog),
      only: true,
    },
    ...(config.roles !== undefined
      ? {
          migrationRole: config.roles.migration.name,
          appRole: config.roles.app.name,
          otherMetaReaders: otherMetaReaders(config.roles) ?? [],
        }
      : {}),
    lintDirectory: directory,
  });
  if (report.applied.length === 0) return `target ${report.target}\nnothing to apply\n`;
  return `target ${report.target}\n${report.applied.map((id) => `applied ${id}`).join("\n")}\n`;
}

/** A boolean option, or OKM1120. Absent is false. */
function booleanFlag(value: unknown, key: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    refuseValue("provision()", `the option \`${key}\``, value, "Pass true or false.");
  }
  return value;
}
