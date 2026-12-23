/**
 * Public entry for `okmodel/migrate`.
 *
 * `defineConfig`, its types, `provision`, and `baseline` for one configured
 * target. `describe` and `buildCatalog` are the programmatic schema API.
 * `plan`, `apply`, and `status` match the CLI commands (D298). `baseline`
 * adopts an existing database (D299).
 */

export { defineConfig, type MigrateConfig, type TargetInput } from "./config.js";
export { type LogicalIdentity } from "./export.js";
export {
  buildCatalog,
  describe,
  type RequiredExtension,
  type SchemaDescription,
  type SchemaRequirements,
} from "./schema-api.js";
export { POSTGRES_FEATURES, type PostgresFeature } from "../capabilities/postgres.js";
export type { FeatureEntry, Registry, Support } from "../capabilities/types.js";
export { provision, type ProvisionOptions } from "./provision.js";
export {
  apply,
  baseline,
  plan,
  status,
  type ApplyOptions,
  type ApplyResult,
  type BaselineOptions,
  type MigrateOptions,
  type PlanOptions,
  type PlanResult,
  type PlanStepResult,
  type StatusResult,
} from "./api.js";
export { Compat, type CompatState } from "../../runtime/compat-words.js";
export { MaxFailures } from "./fleet-config.js";
export type {
  EnsureHeadResult,
  FleetConfig,
  FleetEvent,
  FleetGroup,
  FleetState,
  FleetTarget,
  FleetTargetEvent,
  FleetTargetInput,
  FleetTargetSource,
} from "./fleet-config.js";
export type { FleetRunOptions } from "./fleet-engine.js";

import type {
  FleetConfig as FleetConfigValue,
  FleetEvent as FleetEventValue,
} from "./fleet-config.js";
import type { EnsureHeadResult as EnsureHeadResultValue } from "./fleet-config.js";
import type { FleetRunOptions as FleetRunOptionsValue } from "./fleet-engine.js";

// One `import()` per module: Bun can run the callbacks of two out of order.
let fleetEngineModule: Promise<typeof import("./fleet-engine.js")> | undefined;
let recycleNamedModule: Promise<typeof import("./recycle-named.js")> | undefined;
let optionModule: Promise<typeof import("../../contracts/option.js")> | undefined;

/**
 * Applies a fleet. The same engine as `okm migrate apply --fleet`.
 *
 * @param fleet - The `fleet` object from config
 * @param options - Limits, a frozen plan, and per-target flags
 * @yields One event per target, then a summary
 */
export async function* applyFleet(
  fleet: FleetConfigValue,
  options: FleetRunOptionsValue = {},
): AsyncGenerator<FleetEventValue, void, void> {
  const { applyFleet: run } = await (fleetEngineModule ??= import("./fleet-engine.js"));
  try {
    yield* run(fleet, options);
  } finally {
    await (await (recycleNamedModule ??= import("./recycle-named.js"))).recycleNamed();
  }
}

/** Options for {@link ensureHead}. `url` is the database. There is no configured target. */
export type EnsureHeadOptions = FleetRunOptionsValue & {
  /** Direct Postgres URL. It is not returned. */
  readonly url: string;
};

/**
 * Brings one empty or behind database to the head snapshot.
 *
 * The database is `url`. A string in the old position is OKM1120.
 *
 * @param options - The URL, the project path, and apply flags
 * @returns Applied ids and text with the URL removed
 */
export async function ensureHead(options: EnsureHeadOptions): Promise<EnsureHeadResultValue> {
  const { closedKeys, refuseValue } = await (optionModule ??= import("../../contracts/option.js"));
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    refuseValue(
      "ensureHead()",
      "the arguments",
      options,
      "Pass ensureHead({ url }). It has no configured target.",
    );
  }
  closedKeys("ensureHead()", options, [
    "url",
    "cwd",
    "config",
    "maxFailures",
    "parallel",
    "perHost",
    "group",
    "only",
    "planPath",
    "allowProtected",
    "allowContractGap",
    "allowBlocking",
    "allowPooler",
    "lockWaitMs",
    "lockTimeoutMs",
    "statementTimeoutMs",
    "drift",
    "onProgress",
    "protected",
  ]);
  if (typeof options.url !== "string") {
    refuseValue(
      "ensureHead()",
      "the option `url`",
      options.url,
      'Pass url: "postgres://…". ensureHead has no configured target.',
    );
  }
  const { url, ...rest } = options;
  const { ensureHead: run } = await (fleetEngineModule ??= import("./fleet-engine.js"));
  try {
    return await run(url, rest);
  } finally {
    await (await (recycleNamedModule ??= import("./recycle-named.js"))).recycleNamed();
  }
}
