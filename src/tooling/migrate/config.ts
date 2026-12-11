/**
 * Project configuration for `okm`.
 *
 * Exported from `okmodel/migrate`. The runtime entry stays free of tooling.
 */

/** One migration target. A string is the URL. Protection defaults to false. */
export type TargetInput =
  | string
  | {
      readonly url?: string;
      /** Refuses contract, push, and other non-expand work unless `--allow-protected`. */
      readonly protected?: boolean;
    };

import { requireDuration, type Duration } from "../../contracts/option.js";
import type { RolesInput } from "../../dialects/pg/role/index.js";
import type { WarningIgnore, WarningLevel } from "../../runtime/warnings/catalog.js";
import type { FleetConfig } from "./fleet-config.js";

/** Paths and targets `okm` reads. */
export type MigrateConfig = {
  /** Module that exports the built schema. */
  readonly schema: string;
  /** Directory of table files. `okm check` reports one that the schema does not import. */
  readonly tables?: string;
  /** Directory of generated SQL. Defaults to `migrations`. */
  readonly migrations?: string;
  /** Build output. Defaults to `.okm`. */
  readonly out?: string;
  /**
   * The one target named `default`.
   *
   * A direct Postgres URL, not a pooler. Use {@link MigrateConfig.targets} when
   * there is more than one.
   */
  readonly database?: TargetInput;
  /** Named targets. Replaces `database`. */
  readonly targets?: Readonly<Record<string, TargetInput>>;
  /** Apply against a known pooler URL. The default refuses those hosts. */
  readonly allowPooler?: boolean;
  /**
   * Direct URL for `okm doctor`'s delivery self-test when `database` is pooled.
   *
   * Absent, doctor uses the target URL.
   */
  readonly listen?: string;
  /** Durations for `lock_timeout` and `statement_timeout` during apply. */
  readonly timeouts?: {
    readonly lock?: Duration;
    readonly statement?: Duration;
  };
  /**
   * First migration id that `okm migrate verify` lints.
   *
   * Files before this id in apply order are the adoption baseline: a project
   * that turns the linter on later does not fail on old unreasoned drops.
   * The id itself is linted. `okm migrate apply` still lints every pending
   * migration.
   */
  readonly lintFrom?: string;
  /**
   * Postgres schema this catalog owns.
   *
   * Omitted means `public`. `schema()` still compiles `public`. Tooling
   * places the catalog here before it plans, and stores `okm_meta` here.
   */
  readonly namespace?: string;
  /**
   * Snapshots from `okm catalog export`, one path per owning catalog.
   *
   * `external()` tables are verified against these files.
   */
  readonly external?: readonly string[];
  /**
   * Batched backfill (D195).
   *
   * `batchSize` is what a new plan writes as `batch=`. A step header overrides
   * it at apply time. `pause` waits between committed batches. `statementTimeout`
   * is `statement_timeout` for each batch. Each is a duration. Omitted fields use
   * the built-in defaults: 1000 rows, no pause, and 30 seconds.
   */
  readonly backfill?: {
    readonly batchSize?: number;
    readonly pause?: Duration;
    readonly statementTimeout?: Duration;
  };
  /**
   * Migration role, application role, and the optional reporting role.
   *
   * A name is external unless it is also listed in `managed`. The plan creates
   * a managed role and never drops one. `reporting` receives select only.
   * `columns` grants select or update on named columns.
   */
  readonly roles?: RolesInput;
  /**
   * Usage and create grants on the schema named by `namespace`.
   *
   * Each key is a key of `roles`, or `public`. `"read"` is `USAGE`. A list names `"usage"` and
   * `"create"`.
   */
  readonly grants?: Readonly<Record<string, "read" | readonly ("usage" | "create")[]>>;
  /**
   * Typed `raw()` discovery.
   *
   * `include` is the globs to scan. The default is every `.ts`, `.tsx`, and
   * `.mts` file under `src`. `node_modules`, `dist`, and `.okm` are never scanned.
   */
  readonly raw?: {
    readonly include?: readonly string[];
  };
  /**
   * Development warning levels and project ignores.
   *
   * `okm check` lists `ignore`. A runtime client reports them when the same
   * object is passed to `warnings()` from `okmodel/warnings`.
   */
  readonly warnings?: {
    readonly levels?: Readonly<Record<string, WarningLevel>>;
    readonly ignore?: readonly WarningIgnore[];
  };
  /**
   * Database-per-tenant rollout (D366).
   *
   * Targets come from a list, a function, or an env var. Each database keeps
   * its own history. There is no central registry.
   */
  readonly fleet?: FleetConfig;
};

/**
 * Returns the config unchanged.
 *
 * `database` is one target named `default`. `targets` is the named map.
 * Commands that touch a database require `--target` when several exist.
 *
 * @param config - Schema module, directories, and targets
 * @returns The same config
 */
export function defineConfig(config: MigrateConfig): MigrateConfig {
  return config;
}

/**
 * Reads one config duration as milliseconds.
 *
 * @param value - The option, when the project set it
 * @param option - The option name, for the error
 * @returns Milliseconds, or `undefined` when the option is absent
 */
export function configDuration(value: Duration, option: string): number;
export function configDuration(value: Duration | undefined, option: string): number | undefined;
export function configDuration(value: Duration | undefined, option: string): number | undefined {
  return value === undefined ? undefined : requireDuration(value, "defineConfig()", option);
}
